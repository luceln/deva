/* Run after npm run build:mobile-preview. Uses the default preview, no injected data. */
const path = require('path')
const fs = require('fs')
const assert = require('node:assert/strict')
const root = path.resolve(__dirname, '../../../../..')
const {pathToFileURL} = require('url')
const puppeteer = require(path.join(root,'node_modules/puppeteer'))
const {launchQaBrowser} = require(path.join(root,'.deva/qa/lib/qa-browser.cjs'))
;(async()=>{
 const browser=await launchQaBrowser(puppeteer,{label:'hi-preview',executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--no-sandbox'],viewport:{width:390,height:844}})
 try {
  const page=await browser.newPage();await page.setViewport({width:390,height:844})
  await page.goto(pathToFileURL(path.join(root,'apps/desktop/out/mobile-preview/index.html')).href)
  await page.waitForFunction(()=>document.body.innerText.includes('主对话'))
  await page.evaluate(()=>{const e=[...document.querySelectorAll('*')].find(e=>!e.children.length&&e.textContent.trim()==='主对话');if(!e)throw Error('missing main');e.click()})
  await page.waitForSelector('.mx-dock')
  const kinds=await page.$$eval('.mx-req__kind',es=>es.map(e=>e.textContent))
  for(const k of ['建卡','草稿转正','推进','结项提议','知识入库','联网调研'])assert.ok(kinds.some(s=>s.includes(k)),k)
  assert.ok(await page.$('.mx-batch'));console.log('PASS original B/C/D/F/G and new H/I all mounted')
  // Expand the existing dock through its normal handle, then use real pointer clicks.
  const handle=await page.$('.mx-dock__handle');if(handle){await handle.click();await handle.click()}
  for(const cancel of [false,true]) {
  if(cancel){
   await page.reload();await page.waitForFunction(()=>document.body.innerText.includes('主对话'))
   await page.evaluate(()=>[...document.querySelectorAll('*')].find(e=>!e.children.length&&e.textContent.trim()==='主对话').click())
   await page.waitForSelector('.mx-dock')
   const h=await page.$('.mx-dock__handle');if(h){await h.click();await h.click()}
  }
  for(const kind of ['知识入库','联网调研']){
   const all=await page.$$('.mx-req');let target
   for(const c of all)if(await c.$eval('.mx-req__kind',e=>e.textContent).catch(()=> '')===kind){target=c;break}
   assert.ok(target,kind)
   const click=async(text)=>{for(const b of await target.$$('button'))if(await b.evaluate(e=>e.textContent.trim())===text){await b.evaluate(e=>e.scrollIntoView({block:'center'}));await b.click();return}throw Error('missing '+text)}
   for(const note of ['', '需要先说明依据']){
    await click('有疑问');await target.waitForSelector('input');if(note)await(await target.$('input')).type(note)
    await click('发给我');await page.waitForFunction(k=>[...document.querySelectorAll('.mx-req')].some(c=>c.querySelector('.mx-req__kind')?.textContent===k&&c.textContent.includes('已把这张卡')),{},kind)
   }
   assert.ok((await target.$$eval('button',es=>es.map(e=>e.textContent.trim()))).includes('有疑问'))
   await click(cancel?'取消':kind==='知识入库'?'确认入库':'同意联网')
   await page.waitForFunction(k=>[...document.querySelectorAll('.mx-req')].some(c=>c.querySelector('.mx-req__kind')?.textContent===k&&![...c.querySelectorAll('button')].some(b=>b.textContent.trim()==='有疑问')),{},kind)
   const expected=kind==='知识入库'?(cancel?'已取消，未写入知识库':'已写入知识库'):(cancel?'已取消，未做网络调研':'已同意联网')
   assert.ok((await target.evaluate(e=>e.innerText)).includes(expected),expected)
   console.log('PASS '+kind+' blank/nonblank discussion remains pending, then '+expected)
  }
  }
  fs.mkdirSync(path.join(root,'out'),{recursive:true});await page.screenshot({path:path.join(root,'out/qa-hi-preview.png'),fullPage:true})
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
