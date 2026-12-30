/* Component UI regression: real RequestCard + product CSS, isolated act recorder. */
const path = require('path')
const fs = require('fs')
const http = require('http')
const assert = require('node:assert/strict')
const root = path.resolve(__dirname, '../../../../..')
const esbuild = require(path.join(root, 'node_modules/esbuild'))
const puppeteer = require(path.join(root, 'node_modules/puppeteer'))
const { launchQaBrowser } = require(path.join(root, '.deva/qa/lib/qa-browser.cjs'))
async function main() {
  const blocks = [
    {kind:'reqknowledge',id:'h',title:'QA-H',body:'knowledge',tags:[],source:{kind:'manual'},status:'pending'},
    {kind:'reqresearch',id:'i',query:'QA-I',found:'local',gaps:[],queries:[],maxRounds:1,status:'pending'},
    {kind:'reqdraft',id:'c',title:'QA-C',seq:1,columnLabel:'待澄清',sessionTitle:'不应关联的会话',claim:false},
    {kind:'reqdraft',id:'old',title:'QA-OLD',seq:2,columnLabel:'待澄清',sessionTitle:'原会话',claim:true}
  ]
  const entry = `import React from 'react'; import {createRoot} from 'react-dom/client';
import {RequestCard} from './features/cards/ReqCard';
window.calls=[]; const act=async(item,choice,payload)=>{window.calls.push({id:item.block.id,choice,payload});return {ok:true}};
createRoot(document.getElementById('root')).render(<div className="mx">{${JSON.stringify(blocks)}.map(block=><RequestCard key={block.id} item={{sid:'s',block}} act={act}/>)}</div>);`
  const build = await esbuild.build({stdin:{contents:entry,resolveDir:path.resolve(__dirname,'..'),loader:'tsx'},bundle:true,write:false,format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},loader:{'.svg':'dataurl'}})
  const css = ['../../mobile/mobile.css','../plus.css'].map(p=>fs.readFileSync(path.resolve(__dirname,p),'utf8')).join('\n')
  const html = `<style>${css}</style><div id="root"></div><script>${build.outputFiles[0].text}</script>`
  const server=http.createServer((_,res)=>res.end(html)); await new Promise(r=>server.listen(0,'127.0.0.1',r))
  let browser
  try {
    browser=await launchQaBrowser(puppeteer,{label:'discuss-hi',executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--no-sandbox'],viewport:{width:390,height:844}})
    const page=await browser.newPage(); await page.setViewport({width:390,height:844})
    const errors=[]; page.on('pageerror',e=>errors.push(e.message))
    await page.goto(`http://127.0.0.1:${server.address().port}`); await page.waitForSelector('.mx-req')
    for (const title of ['QA-H','QA-I']) {
      const card=await page.$(`article[aria-label="${title}"]`)
      const click=async text=>{const buttons=await card.$$('button');for(const b of buttons) if((await b.evaluate(e=>e.textContent.trim()))===text){await b.click();return}throw Error(`${title}: missing ${text}`)}
      for(const note of ['', '  为什么需要这一步？  ']) {
        const before = await page.evaluate(()=>window.calls.length)
        await click('有疑问'); await card.waitForSelector('input')
        if(note) await (await card.$('input')).type(note)
        await click('发给我'); await page.waitForFunction(()=>window.calls.length>0)
        await page.waitForFunction(t=>!document.querySelector(`article[aria-label="${t}"] input`),{},title)
        const call=await page.evaluate(()=>window.calls.at(-1))
        assert.equal(call.choice,'discuss'); assert.equal(call.id,title==='QA-H'?'h':'i')
        assert.equal(await page.evaluate(()=>window.calls.length),before+1)
        assert.deepEqual(call.payload,note?{note:note.trim()}:undefined)
        const buttons=await card.$$eval('button',bs=>bs.filter(b=>!b.disabled).map(b=>b.textContent.trim()))
        for(const label of ['有疑问','取消',title==='QA-H'?'确认入库':'同意联网']) assert.ok(buttons.includes(label),label+' remains actionable')
      }
      // Original cancel and confirm still invoke their original actions after discussion.
      await click('取消'); await click(title==='QA-H'?'确认入库':'同意联网')
      const actions=await page.evaluate(()=>window.calls.slice(-2).map(x=>x.choice))
      assert.deepEqual(actions,['reject','accept'])
      console.log(`PASS ${title}: blank/nonblank note, pending, original actions`)
    }
    const texts=await page.$$eval('article',els=>els.map(e=>e.innerText))
    assert.ok(texts[2].includes('仅转正，不认领')); assert.ok(!texts[2].includes('不应关联的会话'))
    assert.ok(texts[3].includes('原会话')); console.log('PASS C: claim=false accurate, claim=true unchanged')
    await page.setViewport({width:320,height:844})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)); assert.deepEqual(errors,[])
    await page.screenshot({path:path.join(root,'out/qa-240-hi.png'),fullPage:true})
    console.log('PASS 320px overflow and page errors; screenshot out/qa-240-hi.png')
  } finally {if(browser)await browser.close();await new Promise(r=>server.close(r))}
}
main().catch(e=>{console.error(e);process.exitCode=1})
