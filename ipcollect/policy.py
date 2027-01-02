"""Network Policies 聚类与聚合图预计算模块。

从 DuckDB 工作库(pathobs + prefix + pgeo)按 origin_asn 对全网前缀的回程 AS_PATH
做自适应穿透 + 比例感知聚类，产出:
  1. asn_policies/  — 按 origin_asn 排序的策略元数据与聚合图路径(供轻引擎直读)
  2. pid_policy     — (origin_asn, pid) -> policy_id 映射(供 byorigin / geo 附列)

性能架构:
  - 阶段 1(DuckDB C++ 向量化): 先按首个 Tier-1 截断 path_raw 并按 (origin_asn, pid, family, has_t1, trunc_raw)
    合并 n_peers(1.5 亿行 -> ~3,400 万条短路径, 语义与全量逐行 100% 等价)。
  - 阶段 2(Python 多进程有界流式): 主进程顺序按 origin_asn 攒批投递 fork 进程池并行聚类,
    有界背压保持低内存, 全网 ~8.9 万 ASN 仅需 ~1.5 分钟。

设计约束:
  - 严格隔离 MOAS: 仅使用 pathobs.origin_asn = X 的路径计算 X 的策略。
  - 双栈先按各自地址族规则(v6 含 AS6939 Tier-1 与 dfz_ref_v6)归一化，再统一进
    同 ASN 池子聚类 → 策略相同的 v4/v6 自动合组，不同的自然分列。
  - 只描述观测到的 AS_PATH 占比与 prepend 事实，不做任何线路质量/优劣评分。
"""
from __future__ import annotations

import hashlib
import json
import math
import multiprocessing as mp
import os
import time
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor, wait, FIRST_COMPLETED
from typing import Iterable, Optional

from . import util

# 与 web/src/lib/bgp.js 的 TIER1 严格一致
TIER1_V4 = frozenset([
    174, 701, 702, 1239, 1299, 2828, 2914, 3257, 3320, 3356, 3491,
    5511, 6453, 6461, 6762, 6830, 7018, 7473, 12956, 1273, 3551, 209,
])
TIER1_V6 = TIER1_V4 | frozenset([6939])

# ── 聚类与聚合参数 ──
MAX_PEEL_DEPTH = 3          # 共同单跳最大穿透深度
PEEL_SINGLE_RATIO = 0.99    # 全局穿透门槛: >=99% 正常前缀都经同一非 Tier-1 上游，不吞掉小众直连策略
PEEL_PFX_MIN_W = 0.90       # 单前缀走共同跳 U 的权重 >=90% 才算该前缀经过 U
NOISE_MIN = 0.05            # 单前缀上游占比 <5% 视作长尾噪声，不进入主签名
SINGLE_DOMINANT_W = 0.93    # 单一上游占比 >=93% 走 O(1) 快速分桶(如 100% CMI / 97% GSL)
DIRECT_MAX_SINGLE = 0.12    # 第 1 跳最大单一上游 <12% 且邻居>=5(全非主导) -> Direct/Heavy Peering
DIRECT_MIN_NEIGH = 5
L1_MERGE_THRESH = 0.34      # 多上游分布向量的 L1 合并阈值(允许单边波动 ~17%，过滤 5% 边缘 Tier-1 抖动)
MAX_POLICIES_PER_ASN = 24   # 单 ASN 最多独立策略数，超出则尾部归入 Other 桶
LOCAL_SPLIT_MIN_PFX = 4     # 组内局部再下钻的最少前缀数
LOCAL_NON_T1_MIN_RATIO = 0.80  # 组内某前缀下一跳 >=80% 为非 Tier-1
LOCAL_MIN_TOP_UP = 0.25        # 下一跳必须存在至少一个占比 >=25% 的清晰非 Tier-1 上游(防泛对等碎片)
GRAPH_CORE_CAP = 36         # 聚合图核心路径上限
GRAPH_MINOR_CAP = 16        # 聚合图增量路径上限
GRAPH_MINOR_MIN_MAXW = 0.10 # 增量路径至少在某前缀达到 >=10% 权重
GRAPH_MINOR_MIN_COV = 0.02  # 增量路径至少覆盖组内 max(1, 2%) 前缀


def _is_t1(asn: int, family: int, use_t1: bool) -> bool:
    if not use_t1:
        return False
    return (asn in TIER1_V6) if family == 6 else (asn in TIER1_V4)


class _PrefixFeat:
    __slots__ = (
        "pid", "family", "tot_peers", "low_vis", "cc", "province", "city",
        "hops", "hop_prepends", "trunc_t1", "trunc_fb",
    )

    def __init__(
        self, pid: int, family: int, tot_peers: int, low_vis: bool,
        cc: str, province: str, city: str,
        hops: list[dict[int, float]],
        hop_prepends: list[dict[int, Counter]],
        trunc_t1: dict[tuple[int, ...], float],
        trunc_fb: dict[tuple[int, ...], float],
    ):
        self.pid = pid
        self.family = family
        self.tot_peers = tot_peers
        self.low_vis = low_vis
        self.cc = cc
        self.province = province
        self.city = city
        self.hops = hops                  # [hop1_dict, hop2_dict, hop3_dict, hop4_dict], 归一化权重
        self.hop_prepends = hop_prepends  # 同下标: upstream_asn -> Counter({repeat: weight})
        self.trunc_t1 = trunc_t1          # 含 Tier-1 的截断路径 -> w_norm (主图来源, 与 PathGraph 一致)
        self.trunc_fb = trunc_fb          # 不含 Tier-1 的路径 -> w_norm (仅整组无 Tier-1 时兜底)


def _extract_prefix_feat_blob(
    origin_asn: int,
    pid: int,
    family: int,
    blob: str,
    low_cut: float,
    geo_tuple: tuple[str, str, str],
) -> Optional[_PrefixFeat]:
    """从 DuckDB 按 (origin_asn, pid, family) 聚合的 blob('1:w:a b c|0:w:...') 提取前缀特征。
    一次扫描同时完成 RLE 折叠、前 4 跳上游计数、各边界 prepend 计数与聚合图路径权重。"""
    hops_raw: list[dict[int, float]] = [{}, {}, {}, {}]
    prepends: list[dict[int, Counter]] = [{}, {}, {}, {}]
    trunc_t1_w: dict[tuple[int, ...], float] = {}
    trunc_fb_w: dict[tuple[int, ...], float] = {}
    tot_peers = 0

    for part in blob.split("|"):
        c1 = part.find(":")
        if c1 < 0:
            continue
        c2 = part.find(":", c1 + 1)
        if c2 < 0:
            continue
        w = int(part[c1 + 1:c2])
        if w <= 0:
            continue
        tr_str = part[c2 + 1:]
        if not tr_str:
            continue
        raw = tuple(map(int, tr_str.split()))
        if not raw or raw[-1] != origin_asn:
            continue
        has_t1 = (part[0] == "1")
        tot_peers += w

        # 从右(origin)往左做一次 RLE: 同时拿 clean 跳序列与每跳连续重复次数(prepend)
        # rle_asns[0]=origin, rle_asns[1]=hop1, rle_asns[2]=hop2, ...
        rle_asns = []
        rle_reps = []
        cur_a = raw[-1]
        cur_c = 1
        for i in range(len(raw) - 2, -1, -1):
            a = raw[i]
            if a == cur_a:
                cur_c += 1
            else:
                rle_asns.append(cur_a)
                rle_reps.append(cur_c)
                if len(rle_asns) >= 5:
                    break
                cur_a = a
                cur_c = 1
        if len(rle_asns) < 5:
            rle_asns.append(cur_a)
            rle_reps.append(cur_c)

        # depth d (0->hop1...3->hop4): 上游是 rle_asns[d+1], 该边界被 prepend 的是 rle_asns[d]
        max_d = len(rle_asns) - 1
        if max_d > 4:
            max_d = 4
        for d in range(max_d):
            up = rle_asns[d + 1]
            hd = hops_raw[d]
            hd[up] = hd.get(up, 0.0) + w
            rep = rle_reps[d]
            if rep > 1:
                pd = prepends[d]
                c = pd.get(up)
                if c is None:
                    c = pd[up] = Counter()
                c[rep] += w

        if has_t1:
            trunc_t1_w[raw] = trunc_t1_w.get(raw, 0.0) + w
        else:
            # 无 Tier-1 路径: 仅保留给整组无 Tier-1 时的兜底图; 若长于 2 跳且去掉首跳后仍有非 origin 上游则去采集点首跳
            fb = raw[1:] if (len(raw) > 2 and raw[1] != origin_asn) else raw
            trunc_fb_w[fb] = trunc_fb_w.get(fb, 0.0) + w

    if tot_peers <= 0:
        return None

    inv = 1.0 / tot_peers
    hops = [{k: v * inv for k, v in h.items()} for h in hops_raw]
    t1_tot = sum(trunc_t1_w.values())
    trunc_t1 = {k: v / t1_tot for k, v in trunc_t1_w.items()} if t1_tot > 0 else {}
    trunc_fb = {k: v * inv for k, v in trunc_fb_w.items()} if not trunc_t1 else {}
    cc, prov, city = geo_tuple
    return _PrefixFeat(
        pid=pid, family=family, tot_peers=tot_peers,
        low_vis=(tot_peers < low_cut),
        cc=cc, province=prov, city=city,
        hops=hops, hop_prepends=prepends, trunc_t1=trunc_t1, trunc_fb=trunc_fb,
    )


def _sig_vector(vec: dict[int, float], depth: int) -> tuple[bool, dict[int, float]]:
    """把单跳权重分布转为 (is_direct_peering, 清洗并归一化的显著上游向量)。"""
    if not vec:
        return (False, {})
    max_w = max(vec.values())
    if depth == 0 and max_w < DIRECT_MAX_SINGLE and len(vec) >= DIRECT_MIN_NEIGH:
        return (True, {})
    kept = {a: w for a, w in vec.items() if w >= NOISE_MIN}
    if not kept:
        if depth == 0 and len(vec) >= DIRECT_MIN_NEIGH:
            return (True, {})
        top_a = max(vec.items(), key=lambda kv: kv[1])[0]
        kept = {top_a: vec[top_a]}
    s = sum(kept.values())
    if s > 0:
        kept = {a: w / s for a, w in kept.items()}
    return (False, kept)


def _l1_dist(a: dict[int, float], b: dict[int, float]) -> float:
    keys = a.keys() | b.keys()
    return sum(abs(a.get(k, 0.0) - b.get(k, 0.0)) for k in keys)


def _cluster_multi_vectors(
    items: list[tuple[_PrefixFeat, dict[int, float]]],
) -> list[list[tuple[_PrefixFeat, dict[int, float]]]]:
    """多上游向量的贪心凝聚聚类: 按 L1 距离合并(不要求上游集合完全严格一致，避免 5% 边缘上游分裂)。"""
    if len(items) <= 1:
        return [items] if items else []

    def _sort_key(item):
        vec = item[1]
        top = sorted(vec.items(), key=lambda kv: (-round(kv[1], 2), kv[0]))[:3]
        return tuple((a, -round(w, 2)) for a, w in top)

    items_sorted = sorted(items, key=_sort_key)
    clusters: list[list[tuple[_PrefixFeat, dict[int, float]]]] = []
    centroids: list[dict[int, float]] = []

    for feat, vec in items_sorted:
        best_i = -1
        best_d = 9e9
        for i, cent in enumerate(centroids):
            d = _l1_dist(vec, cent)
            if d < best_d:
                best_d = d
                best_i = i
        if best_i >= 0 and best_d <= L1_MERGE_THRESH:
            cl = clusters[best_i]
            n = len(cl)
            cent = centroids[best_i]
            inv = 1.0 / (n + 1)
            for k in cent.keys() | vec.keys():
                nw = (cent.get(k, 0.0) * n + vec.get(k, 0.0)) * inv
                if nw > 1e-4:
                    cent[k] = nw
                elif k in cent:
                    del cent[k]
            cl.append((feat, vec))
        else:
            clusters.append([(feat, vec)])
            centroids.append(dict(vec))
    return clusters


def _is_t1_fanout_layer(feats: list[_PrefixFeat], next_d: int, use_t1: bool) -> bool:
    """判断 next_d 这一跳是否已经是 Tier-1 国际扇出层(如 CMI 58453 或 4837 之后的 8 家 Tier-1)。"""
    if not use_t1 or not feats or next_d >= len(feats[0].hops):
        return False
    t1_sum = 0.0
    tot_sum = 0.0
    t1_asns: Counter = Counter()
    non_t1_max = 0.0
    non_t1_w: Counter = Counter()
    for f in feats:
        h = f.hops[next_d]
        for a, w in h.items():
            tot_sum += w
            if _is_t1(a, f.family, use_t1):
                t1_sum += w
                t1_asns[a] += w
            else:
                non_t1_w[a] += w
    if tot_sum <= 0:
        return True
    if non_t1_w:
        non_t1_max = non_t1_w.most_common(1)[0][1] / tot_sum
    if t1_sum / tot_sum >= 0.50 and non_t1_max < 0.35:
        return True
    if len(t1_asns) >= 3 and (t1_asns.most_common(1)[0][1] / tot_sum) < 0.65 and non_t1_max < 0.35:
        return True
    return False


def _check_global_peel(feats: list[_PrefixFeat], use_t1: bool) -> list[int]:
    """检测全 ASN 共同前置单跳链(如 AS24400/AS56040 100% 经 AS9808)。"""
    ref = [f for f in feats if not f.low_vis]
    if not ref:
        ref = feats
    n = len(ref)
    if n == 0:
        return []

    via: list[int] = []
    for d in range(MAX_PEEL_DEPTH):
        if d + 1 >= len(ref[0].hops):
            break
        up_w: Counter = Counter()
        has_next = 0
        for f in ref:
            h = f.hops[d]
            if not h:
                continue
            for a, w in h.items():
                up_w[a] += w
            if f.hops[d + 1]:
                has_next += 1
        if not up_w or has_next / n < 0.85:
            break
        top_asn, _ = up_w.most_common(1)[0]
        via_cnt = sum(1 for f in ref if f.hops[d].get(top_asn, 0.0) >= PEEL_PFX_MIN_W)
        if via_cnt / n < PEEL_SINGLE_RATIO:
            break
        if use_t1 and (top_asn in TIER1_V4 or (top_asn in TIER1_V6 and any(f.family == 6 for f in ref))):
            break
        if _is_t1_fanout_layer(ref, d + 1, use_t1):
            break
        via.append(top_asn)
    return via


def _try_local_peel_group(
    feats: list[_PrefixFeat],
    single_up: int,
    base_via: list[int],
    depth: int,
    use_t1: bool,
) -> Optional[list[tuple[list[int], bool, bool, list[_PrefixFeat], int]]]:
    """对单一非 Tier-1 上游组尝试局部下钻 1 跳。"""
    if depth + 1 >= len(feats[0].hops) or len(feats) < LOCAL_SPLIT_MIN_PFX:
        return None
    if use_t1 and (single_up in TIER1_V4 or (single_up in TIER1_V6 and any(f.family == 6 for f in feats))):
        return None

    next_d = depth + 1
    non_t1_feats: list[tuple[_PrefixFeat, dict[int, float]]] = []
    stay_feats: list[_PrefixFeat] = []

    for f in feats:
        nh = f.hops[next_d]
        if not nh:
            stay_feats.append(f)
            continue
        non_t1_items = [(a, w) for a, w in nh.items() if not _is_t1(a, f.family, use_t1)]
        non_t1_w = sum(w for _, w in non_t1_items)
        max_non_t1 = max((w for _, w in non_t1_items), default=0.0)
        if non_t1_w >= LOCAL_NON_T1_MIN_RATIO and max_non_t1 >= LOCAL_MIN_TOP_UP:
            _, sv = _sig_vector(nh, next_d)
            if sv:
                non_t1_feats.append((f, sv))
            else:
                stay_feats.append(f)
        else:
            stay_feats.append(f)

    if not non_t1_feats:
        return None
    if stay_feats and len(non_t1_feats) < 2 and len(feats) >= 20:
        return None

    single_buckets: dict[int, list[_PrefixFeat]] = defaultdict(list)
    multi_items: list[tuple[_PrefixFeat, dict[int, float]]] = []
    for f, sv in non_t1_feats:
        top_a, top_w = max(sv.items(), key=lambda kv: kv[1])
        if top_w >= SINGLE_DOMINANT_W:
            single_buckets[top_a].append(f)
        else:
            multi_items.append((f, sv))

    sub_groups: list[tuple[list[int], bool, bool, list[_PrefixFeat], int]] = []
    sub_via = base_via + [single_up]
    for _, bfeats in single_buckets.items():
        sub_groups.append((sub_via, False, False, bfeats, next_d))
    for cl in _cluster_multi_vectors(multi_items):
        sub_groups.append((sub_via, False, False, [x[0] for x in cl], next_d))

    if len(sub_groups) >= 6 and max(len(g[3]) for g in sub_groups) < 0.30 * len(feats):
        return None
    if stay_feats:
        sub_groups.append((base_via, False, False, stay_feats, depth))
    return sub_groups


def _compute_geo_hint(feats: list[_PrefixFeat], geo_on: bool) -> Optional[dict]:
    """统计组内地域集中度: 城市 >=75% -> 省 >=80% -> 国家 >=80%，分散返回 None。"""
    if not geo_on or not feats:
        return None
    n = len(feats)
    cities: Counter = Counter()
    provs: Counter = Counter()
    ccs: Counter = Counter()
    for f in feats:
        if f.cc and f.cc != "ZZ":
            ccs[f.cc] += 1
            if f.province:
                provs[(f.cc, f.province)] += 1
            if f.city:
                cities[(f.cc, f.province, f.city)] += 1
    if cities:
        (cc, prov, city), cnt = cities.most_common(1)[0]
        if cnt / n >= 0.75:
            return {"level": "city", "cc": cc, "province": prov, "city": city, "ratio": round(cnt / n, 3)}
    if provs:
        (cc, prov), cnt = provs.most_common(1)[0]
        if cnt / n >= 0.80:
            return {"level": "province", "cc": cc, "province": prov, "city": "", "ratio": round(cnt / n, 3)}
    if ccs:
        cc, cnt = ccs.most_common(1)[0]
        if cnt / n >= 0.80:
            return {"level": "cc", "cc": cc, "province": "", "city": "", "ratio": round(cnt / n, 3)}
    return None


def _build_group_graph(feats: list[_PrefixFeat]) -> list[dict]:
    """方案 B 聚合图数据: 组内每前缀等权归一汇总截断路径，区分 Core(实线) 与 Minority(浅色点线)。
    与 PathGraph.svelte 一致: 只要组内存在 Tier-1 路径，只保留含 Tier-1 的路径;
    仅当整组无 Tier-1 路径(如国内局部转接或 dn42)时兜底用非 Tier-1 路径。"""
    n = len(feats)
    if n == 0:
        return []

    t1_feats = [f for f in feats if f.trunc_t1]
    use_t1_only = bool(t1_feats)

    sum_w: dict[tuple[int, ...], float] = {}
    pfx_cnt: dict[tuple[int, ...], int] = {}
    max_w: dict[tuple[int, ...], float] = {}

    if use_t1_only:
        denom = len(t1_feats)
        for f in t1_feats:
            for tr, wn in f.trunc_t1.items():
                sum_w[tr] = sum_w.get(tr, 0.0) + wn
                pfx_cnt[tr] = pfx_cnt.get(tr, 0) + 1
                prev = max_w.get(tr, 0.0)
                if wn > prev:
                    max_w[tr] = wn
    else:
        denom = n
        for f in feats:
            for tr, wn in f.trunc_fb.items():
                sum_w[tr] = sum_w.get(tr, 0.0) + wn
                pfx_cnt[tr] = pfx_cnt.get(tr, 0) + 1
                prev = max_w.get(tr, 0.0)
                if wn > prev:
                    max_w[tr] = wn

    if not sum_w:
        return []

    ranked = sorted(sum_w.keys(), key=lambda tr: (-sum_w[tr], -pfx_cnt[tr], len(tr), tr))

    core: list[tuple[int, ...]] = []
    core_edges: set[tuple[int, int]] = set()

    def _edges_of(tr: tuple[int, ...]) -> list[tuple[int, int]]:
        clean = []
        for a in tr:
            if not clean or clean[-1] != a:
                clean.append(a)
        return [(clean[i], clean[i + 1]) for i in range(len(clean) - 1)]

    for tr in ranked:
        if pfx_cnt[tr] / denom >= 0.5:
            core.append(tr)
            core_edges.update(_edges_of(tr))
            if len(core) >= GRAPH_CORE_CAP:
                break

    if not core:
        acc = 0.0
        tot = sum(sum_w.values()) or 1.0
        for tr in ranked[:16]:
            core.append(tr)
            core_edges.update(_edges_of(tr))
            acc += sum_w[tr]
            if acc / tot >= 0.75 and len(core) >= 4:
                break

    core_set = set(core)

    min_pfx = max(1, math.ceil(GRAPH_MINOR_MIN_COV * denom))
    minor: list[tuple[int, ...]] = []
    for tr in ranked:
        if tr in core_set:
            continue
        if pfx_cnt[tr] < min_pfx or max_w[tr] < GRAPH_MINOR_MIN_MAXW:
            continue
        edges = _edges_of(tr)
        if not any(e not in core_edges for e in edges):
            continue
        minor.append(tr)
        if len(minor) >= GRAPH_MINOR_CAP:
            break

    out = []
    for tr in core:
        out.append({
            "r": list(tr),
            "w": max(1, int(round((sum_w[tr] / denom) * 1000))),
            "c": pfx_cnt[tr],
            "m": 0,
        })
    for tr in minor:
        out.append({
            "r": list(tr),
            "w": max(1, int(round((sum_w[tr] / denom) * 1000))),
            "c": pfx_cnt[tr],
            "m": 1,
        })
    return out


def _summarize_group(
    origin_asn: int,
    policy_id: int,
    via: list[int],
    low_vis: bool,
    direct_peering: bool,
    is_other: bool,
    feats: list[_PrefixFeat],
    depth: int,
    geo_on: bool,
) -> dict:
    """组装单条 asn_policies 产出记录。"""
    n = len(feats)
    n_v4 = sum(1 for f in feats if f.family == 4)
    n_v6 = n - n_v4

    up_sum: Counter = Counter()
    prep_acc: dict[int, Counter] = defaultdict(Counter)
    if not direct_peering:
        for f in feats:
            h = f.hops[depth] if depth < len(f.hops) else {}
            if not h and depth > 0:
                h = f.hops[depth - 1]
            for a, w in h.items():
                up_sum[a] += w
            pmap = f.hop_prepends[depth] if depth < len(f.hop_prepends) else {}
            for a, cnt in pmap.items():
                prep_acc[a].update(cnt)

    upstreams = []
    if up_sum and n > 0:
        items = [(a, s / n) for a, s in up_sum.most_common()]
        shown = [(a, r) for a, r in items if r >= 0.03][:6]
        if not shown:
            shown = items[:3]
        for a, r in shown:
            rep = 1
            pc = prep_acc.get(a)
            if pc:
                tot_up_peers = sum(
                    f.tot_peers * f.hops[depth].get(a, 0.0)
                    for f in feats if depth < len(f.hops)
                )
                prep_peers = sum(pc.values())
                if tot_up_peers > 0 and prep_peers / tot_up_peers >= 0.25:
                    rep = pc.most_common(1)[0][0]
            upstreams.append({"asn": int(a), "pct": round(r, 4), "rep": int(rep)})

    sig_parts = [
        "o" if is_other else ("d" if direct_peering else "n"),
        "l" if low_vis else "f",
        ",".join(str(x) for x in via),
        ",".join(f"{u['asn']}:{int(round(u['pct'] * 10))}" for u in upstreams[:4]),
    ]
    policy_key = hashlib.sha1("|".join(sig_parts).encode("ascii")).hexdigest()[:8]

    geo_hint = _compute_geo_hint(feats, geo_on)
    graph_paths = _build_group_graph(feats)

    return {
        "origin_asn": origin_asn,
        "policy_id": policy_id,
        "policy_key": policy_key,
        "via_asns": via,
        "upstreams": upstreams,
        "n_v4": n_v4,
        "n_v6": n_v6,
        "n_total": n,
        "low_vis": low_vis,
        "direct_peering": direct_peering,
        "is_other": is_other,
        "geo_hint": geo_hint,
        "graph_paths": graph_paths,
        "pids": [f.pid for f in feats],
    }


def _matches_via(f: _PrefixFeat, via: list[int]) -> bool:
    for d, u in enumerate(via):
        if d >= len(f.hops) or f.hops[d].get(u, 0.0) < 0.50:
            return False
    return True


def cluster_asn(
    origin_asn: int,
    feats: list[_PrefixFeat],
    *,
    geo_on: bool = True,
    use_t1: bool = True,
) -> list[dict]:
    """对单个 origin_asn 下的全部前缀做策略聚类，返回按前缀数降序排列的策略列表。"""
    if not feats:
        return []

    via = _check_global_peel(feats, use_t1)

    via_buckets: list[tuple[list[int], list[_PrefixFeat]]] = []
    if via:
        matched = [f for f in feats if _matches_via(f, via)]
        bypassed = [f for f in feats if not _matches_via(f, via)]
        if matched:
            via_buckets.append((via, matched))
        if bypassed:
            via_buckets.append(([], bypassed))
    else:
        via_buckets.append(([], feats))

    raw_groups: list[tuple[list[int], bool, bool, bool, list[_PrefixFeat], int]] = []

    for gvia, gfeats in via_buckets:
        base_depth = len(gvia)
        for lv in (False, True):
            sub = [f for f in gfeats if f.low_vis == lv]
            if not sub:
                continue
            direct_list: list[_PrefixFeat] = []
            empty_list: list[_PrefixFeat] = []
            single_buckets: dict[int, list[_PrefixFeat]] = defaultdict(list)
            multi_items: list[tuple[_PrefixFeat, dict[int, float]]] = []

            for f in sub:
                h = f.hops[base_depth] if base_depth < len(f.hops) else {}
                if not h and base_depth > 0:
                    h = f.hops[base_depth - 1]
                is_direct, sv = _sig_vector(h, base_depth)
                if is_direct:
                    direct_list.append(f)
                elif not sv:
                    empty_list.append(f)
                else:
                    top_a, top_w = max(sv.items(), key=lambda kv: kv[1])
                    if top_w >= SINGLE_DOMINANT_W:
                        single_buckets[top_a].append(f)
                    else:
                        multi_items.append((f, sv))

            if direct_list:
                raw_groups.append((gvia, lv, True, False, direct_list, base_depth))
            if empty_list:
                raw_groups.append((gvia, lv, False, False, empty_list, base_depth))

            for single_up, bfeats in single_buckets.items():
                if not lv:
                    split = _try_local_peel_group(bfeats, single_up, gvia, base_depth, use_t1)
                    if split:
                        for svia, slv, sdir, sfeats, sdep in split:
                            raw_groups.append((svia, slv, sdir, False, sfeats, sdep))
                        continue
                raw_groups.append((gvia, lv, False, False, bfeats, base_depth))

            for cl in _cluster_multi_vectors(multi_items):
                raw_groups.append((gvia, lv, False, False, [x[0] for x in cl], base_depth))

    raw_groups.sort(key=lambda g: (-len(g[4]), g[1], g[2], g[0]))

    if len(raw_groups) > MAX_POLICIES_PER_ASN:
        head = raw_groups[:MAX_POLICIES_PER_ASN - 1]
        tail_feats: list[_PrefixFeat] = []
        for g in raw_groups[MAX_POLICIES_PER_ASN - 1:]:
            tail_feats.extend(g[4])
        head.append((via, False, False, True, tail_feats, len(via)))
        raw_groups = head

    policies = []
    used_keys: set[str] = set()
    for idx, (gvia, glv, gdir, goth, gfeats, gdep) in enumerate(raw_groups, start=1):
        rec = _summarize_group(
            origin_asn=origin_asn, policy_id=idx,
            via=gvia, low_vis=glv, direct_peering=gdir, is_other=goth,
            feats=gfeats, depth=gdep, geo_on=geo_on,
        )
        k = rec["policy_key"]
        if k in used_keys:
            k = f"{k}{idx}"
            rec["policy_key"] = k
        used_keys.add(k)
        policies.append(rec)
    return policies


# ── 多进程 worker 状态(fork 共享只读 geo_map, 零序列化开销) ──
_W_GEO_MAP: dict[int, tuple[str, str, str]] = {}
_W_LOW_V4: float = 3.0
_W_LOW_V6: float = 3.0
_W_GEO_ON: bool = True
_W_USE_T1: bool = True


def _worker_process_batch(
    batch_asns: list[tuple[int, list[tuple[int, int, str]]]],
) -> tuple[list[dict], list[tuple[int, int, int]]]:
    """处理一批 ASN: [(origin_asn, [(pid, fam, blob), ...]), ...]。"""
    pol_out: list[dict] = []
    map_out: list[tuple[int, int, int]] = []
    gmap = _W_GEO_MAP
    lv4, lv6 = _W_LOW_V4, _W_LOW_V6
    geo_on, use_t1 = _W_GEO_ON, _W_USE_T1

    for oasn, pid_entries in batch_asns:
        feats: list[_PrefixFeat] = []
        for pid, fam, blob in pid_entries:
            f = _extract_prefix_feat_blob(
                oasn, pid, fam, blob, lv6 if fam == 6 else lv4,
                gmap.get(pid, ("ZZ", "", "")),
            )
            if f is not None:
                feats.append(f)
        if not feats:
            continue
        pols = cluster_asn(oasn, feats, geo_on=geo_on, use_t1=use_t1)
        for p in pols:
            pids = p.pop("pids")
            pid_id = p["policy_id"]
            for pid in pids:
                map_out.append((oasn, pid, pid_id))
            pol_out.append(p)
    return pol_out, map_out


def _build_pretrunc_sql(where_sql: str, use_t1: bool) -> str:
    """在 DuckDB C++ 引擎内按首个非-origin Tier-1 截断、合并同路径 peer 权重，并按 (origin_asn, pid, family)
    打包成单行 blob(1.5 亿行 -> ~155 万行)，大幅消除 Python/IPC 逐行转换与序列化开销。
    """
    if use_t1:
        pos_exprs = [f"CASE WHEN origin_asn <> {x} THEN list_position(a, '{x}') END" for x in sorted(TIER1_V4)]
        pos_exprs.append("CASE WHEN family=6 AND origin_asn <> 6939 THEN list_position(a, '6939') END")
        ft1 = "least(" + ",".join(pos_exprs) + ", 2000000000)"
        return f"""
            WITH base AS (
                SELECT origin_asn, pid, family, n_peers, string_split(path_raw, ' ') AS a
                FROM pathobs po {where_sql}
            ),
            tr AS (
                SELECT origin_asn, pid, family, n_peers,
                       ({ft1} < 2000000000) AS has_t1,
                       array_to_string(
                         CASE WHEN {ft1} < 2000000000 THEN a[{ft1}:]
                              ELSE a[greatest(1, len(a) - 5):] END,
                         ' '
                       ) AS trunc_raw
                FROM base
            ),
            g AS (
                SELECT origin_asn, pid, family, has_t1, trunc_raw, sum(n_peers)::BIGINT AS w
                FROM tr
                GROUP BY origin_asn, pid, family, has_t1, trunc_raw
            )
            SELECT origin_asn, pid, family,
                   string_agg((CASE WHEN has_t1 THEN '1' ELSE '0' END) || ':' || w::VARCHAR || ':' || trunc_raw, '|') AS blob
            FROM g
            GROUP BY origin_asn, pid, family
            ORDER BY origin_asn, pid
        """
    return f"""
        WITH base AS (
            SELECT origin_asn, pid, family, n_peers, string_split(path_raw, ' ') AS a
            FROM pathobs po {where_sql}
        ),
        tr AS (
            SELECT origin_asn, pid, family, n_peers,
                   FALSE AS has_t1,
                   array_to_string(a[greatest(1, len(a) - 5):], ' ') AS trunc_raw
            FROM base
        ),
        g AS (
            SELECT origin_asn, pid, family, has_t1, trunc_raw, sum(n_peers)::BIGINT AS w
            FROM tr
            GROUP BY origin_asn, pid, family, has_t1, trunc_raw
        )
        SELECT origin_asn, pid, family,
               string_agg('0:' || w::VARCHAR || ':' || trunc_raw, '|') AS blob
        FROM g
        GROUP BY origin_asn, pid, family
        ORDER BY origin_asn, pid
    """


def compute_policies_for_asns(
    con,
    asns: Optional[Iterable[int]] = None,
    *,
    dfz_ref_v4: float,
    dfz_ref_v6: float,
    geo_on: bool = True,
    use_t1: bool = True,
    log_progress: bool = False,
) -> tuple[list[dict], list[tuple[int, int, int]]]:
    """从 DuckDB 工作库计算指定 ASN(或全网 asns=None)的策略。
    返回 (policy_rows, pid_policy_rows=[(origin_asn, pid, policy_id), ...])。
    """
    global _W_GEO_MAP, _W_LOW_V4, _W_LOW_V6, _W_GEO_ON, _W_USE_T1
    t0 = time.time()
    low_v4 = max(3.0, 0.2 * max(1.0, dfz_ref_v4))
    low_v6 = max(3.0, 0.2 * max(1.0, dfz_ref_v6))

    asn_list = sorted({int(a) for a in asns}) if asns is not None else None
    where_sql = f"WHERE po.origin_asn IN ({','.join(map(str, asn_list))})" if asn_list is not None else "WHERE po.origin_asn IS NOT NULL"

    has_pgeo = bool(con.execute(
        "SELECT 1 FROM information_schema.tables WHERE table_name='pgeo'"
    ).fetchone())
    geo_map: dict[int, tuple[str, str, str]] = {}
    if geo_on and has_pgeo:
        if asn_list is not None:
            grows = con.execute(f"""
                SELECT DISTINCT p.pid, COALESCE(p.cc,'ZZ'), COALESCE(p.province,''), COALESCE(p.city,'')
                FROM pgeo p
                JOIN (SELECT DISTINCT pid FROM pathobs po {where_sql}) sub ON sub.pid = p.pid
            """).fetchall()
        else:
            grows = con.execute(
                "SELECT pid, COALESCE(cc,'ZZ'), COALESCE(province,''), COALESCE(city,'') FROM pgeo"
            ).fetchall()
        for pid, cc, prov, city in grows:
            geo_map[int(pid)] = (cc, prov, city)

    _W_GEO_MAP = geo_map
    _W_LOW_V4 = low_v4
    _W_LOW_V6 = low_v6
    _W_GEO_ON = geo_on
    _W_USE_T1 = use_t1

    if log_progress:
        util.log("  policies: DuckDB 预截断聚合 pathobs...")
    sql = _build_pretrunc_sql(where_sql, use_t1)
    cur = con.execute(sql)

    # 全网模式启用 fork 进程池并行聚类; 少量 ASN 抽样走单进程避免建池开销
    workers = 1
    if asn_list is None:
        workers = max(1, min(8, (os.cpu_count() or 4) - 1))
    use_pool = workers > 1 and "fork" in mp.get_all_start_methods()

    policy_rows: list[dict] = []
    pid_policy_rows: list[tuple[int, int, int]] = []
    done_asns = 0

    def _consume(pols: list[dict], maps: list[tuple[int, int, int]], n_asns: int):
        nonlocal done_asns
        policy_rows.extend(pols)
        pid_policy_rows.extend(maps)
        done_asns += n_asns
        if log_progress and (done_asns // 15000) > ((done_asns - n_asns) // 15000):
            util.log(f"  policies: {util.human(done_asns)} ASNs, {util.human(len(policy_rows))} policies ({time.time() - t0:.1f}s)")

    pool = ProcessPoolExecutor(max_workers=workers, mp_context=mp.get_context("fork")) if use_pool else None
    inflight: dict = {}
    max_inflight = workers * 2

    def _drain_one(block: bool = True):
        if not inflight:
            return
        done_set, _ = wait(inflight.keys(), return_when=FIRST_COMPLETED if block else "ALL_COMPLETED")
        for fut in done_set:
            n_a = inflight.pop(fut)
            p_res, m_res = fut.result()
            _consume(p_res, m_res, n_a)

    def _submit(batch_asns: list):
        if not batch_asns:
            return
        if pool is None:
            p_res, m_res = _worker_process_batch(batch_asns)
            _consume(p_res, m_res, len(batch_asns))
            return
        while len(inflight) >= max_inflight:
            _drain_one(block=True)
        fut = pool.submit(_worker_process_batch, batch_asns)
        inflight[fut] = len(batch_asns)

    try:
        cur_asn: Optional[int] = None
        asn_pids: list[tuple[int, int, str]] = []
        pending_batch: list = []
        pending_pids = 0

        def _flush_asn():
            nonlocal asn_pids, pending_batch, pending_pids
            if cur_asn is not None and asn_pids:
                pending_batch.append((cur_asn, asn_pids))
                pending_pids += len(asn_pids)
                if len(pending_batch) >= 256 or pending_pids >= 3000:
                    _submit(pending_batch)
                    pending_batch = []
                    pending_pids = 0
            asn_pids = []

        while True:
            rows = cur.fetchmany(32768)
            if not rows:
                break
            for oasn, pid, fam, blob in rows:
                oasn = int(oasn)
                if oasn != cur_asn:
                    _flush_asn()
                    cur_asn = oasn
                asn_pids.append((int(pid), int(fam), blob))

        _flush_asn()
        if pending_batch:
            _submit(pending_batch)
        while inflight:
            _drain_one(block=True)
    finally:
        if pool is not None:
            pool.shutdown(wait=True)
        _W_GEO_MAP = {}

    # 多进程完成顺序不保证按 origin_asn，最后排回确定顺序
    policy_rows.sort(key=lambda p: (p["origin_asn"], p["policy_id"]))
    if log_progress:
        util.log(f"  policies 完成: {util.human(done_asns)} ASNs -> {util.human(len(policy_rows))} policies ({time.time() - t0:.1f}s)")
    return policy_rows, pid_policy_rows


def policy_row_to_parquet_tuple(p: dict) -> tuple:
    """把 policy dict 转为固定列序 tuple，供 CSV/Parquet 导出。"""
    return (
        p["origin_asn"],
        p["policy_id"],
        p["policy_key"],
        json.dumps(p["via_asns"], separators=(",", ":")),
        json.dumps(p["upstreams"], separators=(",", ":")),
        p["n_v4"],
        p["n_v6"],
        p["n_total"],
        p["low_vis"],
        p["direct_peering"],
        p["is_other"],
        json.dumps(p["geo_hint"], ensure_ascii=False, separators=(",", ":")) if p["geo_hint"] else "",
        json.dumps(p["graph_paths"], separators=(",", ":")),
    )
