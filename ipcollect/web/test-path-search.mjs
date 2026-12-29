// Run against a local full peeras export served by ./ipc serve.
// Override URL or CHROME to exercise another deployment or browser.
import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'

const base = process.env.URL || 'http://127.0.0.1:8787'
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || '/usr/bin/google-chrome-stable',
  headless: true,
})
try {
  const page = await browser.newPage()
  const requests = []
  page.on('request', req => {
    if (/\/parquet\/pathsearch(?:_v6)?\//.test(req.url())) {
      requests.push({ method: req.method(), url: req.url(), range: req.headers().range })
    }
  })
  await page.goto(new URL('/advanced?lang=en', base).href, { waitUntil: 'domcontentloaded' })
  // The SSR snapshot keeps the app inert until the route is interactive.
  await page.waitForSelector('#app:not([inert]) .topbar .sb input')
  const fields = await page.$$('.secondary .field input')
  await fields.at(-1).type('1299 13335')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => {
    const msg = document.querySelector('.statusline .msg')
    return msg?.offsetHeight && msg.innerText.includes('AS_PATH') && document.querySelector('.statusline .spin')
  })
  await page.waitForFunction(() => {
    const counts = document.querySelector('.statusline .msg')?.innerText.match(/(\d+)\/(\d+)/)
    return counts && Number(counts[1]) > 0 && Number(counts[1]) < Number(counts[2])
  }, { timeout: 120000 })
  await page.waitForSelector('.tablewrap.streaming tr.prow', { timeout: 120000 })
  await page.waitForSelector('.tablewrap:not(.streaming) tr.prow', { timeout: 180000 })
  const n = requests.length
  assert(n > 12, 'Requires a full dataset with more than 12 pathsearch shards')
  assert(requests.every(r => r.method === 'GET' && !r.range), 'Expected only whole-file GETs')
  assert.equal(new Set(requests.map(r => r.url)).size, n)
  const first = await page.$eval('tr.prow .pfx', el => el.innerText)
  await page.click('.pager .pgbtn:last-child')
  await page.waitForFunction(prev => document.querySelector('tr.prow .pfx')?.innerText !== prev &&
    document.querySelector('.pgn')?.innerText.includes('2') && !document.querySelector('.statusline .spin'), {}, first)
  assert.equal(requests.length, n, 'Page 2 must reuse the ranked results')
  console.log(`OK: visible scan progress + streaming preview, ${n} GETs, no HEAD or Range, cached page 2`)
} finally {
  await browser.close()
}
