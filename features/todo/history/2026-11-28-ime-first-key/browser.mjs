// Optional rendered acceptance: set AIDIARY_PLAYWRIGHT_MODULE to an installed
// Playwright package. Only the isolated frozen demo is read or changed.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startDemoServer } from '../../../../app/demo/service.mjs';
import { scriptsRoot } from '../../../../shared/paths.mjs';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.AIDIARY_PLAYWRIGHT_MODULE||'playwright');
const output=path.join(scriptsRoot,'.local','todo-ime-20261128');
await fs.mkdir(output,{recursive:true});
const temporary=path.join(output,'tmp');await fs.mkdir(temporary,{recursive:true});
process.env.TEMP=process.env.TMP=process.env.TMPDIR=temporary;
const service=await startDemoServer({runtimeRoot:path.join(output,'demo')});
const report={evidence:'Headless Edge, frozen demo, Chromium IME protocol; no physical Windows IME or personal data',cases:[],errors:[]};
let browser;
try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  for(const locale of ['zh','en'])for(const width of [1280,390]){
    const context=await browser.newContext({viewport:{width,height:900}}),page=await context.newPage();
    await context.route('**/*',route=>new URL(route.request().url()).origin===service.url?route.continue():route.abort());
    page.on('pageerror',error=>report.errors.push(error.message));
    const cdp=await context.newCDPSession(page);
    const check=async(name,action)=>{await action();report.cases.push({locale,width,name});console.log(`PASS ${locale}/${width}: ${name}`);};
    const selected=async input=>assert.deepEqual(await input.evaluate(node=>({focused:node===document.activeElement,readOnly:node.readOnly,editing:node.getAttribute('data-text-editing')})),{focused:true,readOnly:false,editing:'false'});
    const compose=async(input,value)=>{
      await cdp.send('Input.imeSetComposition',{text:'n',selectionStart:1,selectionEnd:1});
      assert.equal(await input.inputValue(),'n','the first composing letter must replace a selected cell');
      await cdp.send('Input.imeSetComposition',{text:'ni',selectionStart:2,selectionEnd:2});
      assert.equal(await input.inputValue(),'ni');
      await cdp.send('Input.insertText',{text:value});assert.equal(await input.inputValue(),value);
    };
    await page.goto(service.url+'/?lang='+locale);
    await page.waitForSelector('.todo-row');await page.evaluate(()=>document.fonts.ready);
    await page.locator('.todo-add').click();
    const row=page.locator('.todo-row').last(),name=row.locator('.todo-project'),text=row.locator('.todo-text');
    await name.fill('输入法回归项目');
    await page.evaluate(()=>{
      window.imeEvents=[];
      for(const type of ['compositionstart','compositionend','input'])document.addEventListener(type,event=>{
        if(event.target.matches('.todo-text,.todo-project'))window.imeEvents.push({type,data:event.data,isComposing:event.isComposing});
      });
    });
    await check('new project to content: first letter enters composition',async()=>{
      await name.press('ArrowRight');await selected(text);await compose(text,'你好');
      const events=await page.evaluate(()=>window.imeEvents);
      assert.equal(events[0].type,'compositionstart');assert.ok(events.some(event=>event.type==='input'&&event.data==='n'&&event.isComposing));
    });
    await check('Enter confirmation leaves the same cell ready for another IME replacement',async()=>{
      await text.press('Enter');await selected(text);await compose(text,'重新输入');
      await text.press('Enter');await selected(text);
    });
    await check('ordinary typing still replaces the selected cell',async()=>{
      await text.press('a');await text.press('b');assert.equal(await text.inputValue(),'ab');
      await text.press('Enter');await selected(text);
    });
    await check('horizontal navigation to an existing project accepts first-letter IME',async()=>{
      await text.evaluate(node=>node.setSelectionRange(0,0));await text.press('ArrowLeft');await selected(name);
      await compose(name,'项目更新');await name.press('Enter');await selected(name);
    });
    await check('F2 preserves caret editing and native text undo',async()=>{
      await name.press('ArrowRight');await selected(text);await text.press('F2');
      await text.evaluate(node=>node.setSelectionRange(1,1));await text.press('x');
      assert.equal(await text.inputValue(),'axb');await text.press('Control+z');assert.equal(await text.inputValue(),'ab');
      await text.press('Enter');await selected(text);
    });
    await check('vertical navigation keeps the new target ready for IME',async()=>{
      await text.press('ArrowUp');const target=page.locator('.todo-text:focus');await selected(target);
      await compose(target,'垂直输入');await target.press('Enter');await selected(target);
    });
    await check('selected cells retain page undo',async()=>{
      await page.locator('.todo-text:focus').press('Control+s');
      await page.waitForFunction(()=>!document.querySelector('.todo-status').textContent);
      const target=page.locator('.todo-text:focus');await selected(target);await target.press('Control+z');
      await page.waitForFunction(()=>[...document.querySelectorAll('.todo-text')].every(node=>node.value!=='垂直输入'));
    });
    await check('Tab focus is IME-ready before the next key',async()=>{
      await name.click();await name.press('Tab');await selected(text);await compose(text,'切换输入');
      await text.press('Enter');await text.press('Control+s');
      await page.waitForFunction(()=>!document.querySelector('.todo-status').textContent);
    });
    await page.locator('.edit-toast').waitFor({state:'hidden'});
    await page.locator('.todo-editor').evaluate(node=>{node.scrollTop=0;});
    await page.locator('.todo-document').screenshot({path:path.join(output,`todo-ime-${locale}-${width}.png`)});
    await context.close();
  }
  assert.deepEqual(report.errors,[]);report.passed=report.cases.length;
}catch(error){report.failure=error.stack;process.exitCode=1;}
finally{
  await browser?.close();await service.close();
  await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}
