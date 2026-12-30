const D=process.cwd()+'/mcp/';
await send('Page.navigate',{url:'http://localhost:5199/src/index.css?raw'}); await sleep(1200); await js(`document.open();document.write(${JSON.stringify(fs.readFileSync(D+'split.html','utf8'))});document.close()`); await sleep(4500);
const inn=(s)=>js(`(()=>{const document=window.frames[0].document;return ${s}})()`);
await inn("[...document.querySelectorAll('button,a')].find(b=>/^Continue with/.test(b.innerText.trim()))?.click()"); await sleep(4000);
await at(498.5,100); await sleep(2500);
await inn("[...document.querySelectorAll('button')].filter(b=>/Hide this panel/i.test((b.ariaLabel||'')+(b.title||''))).forEach(b=>b.click())"); await sleep(1500);
for(let i=0;i<30&&!(await inn("/Dagster is running/.test(document.body.innerText)"));i++) await sleep(1000); await inn("[...document.querySelectorAll('button')].filter(b=>/^Dismiss$|^Close$/.test(b.ariaLabel||'')).forEach(b=>b.click())"); await inn("document.querySelector('.react-flow__controls-fitview')?.click()"); await sleep(1200);
const ask=fs.readFileSync(D+'prompt.txt','utf8').trim();
await beat('c-ask','Claude Code + Dagster Designer'); await show(300); for(let i=0;i<=ask.length;i+=9){await js(`document.getElementById('i').textContent=${JSON.stringify(ask.slice(0,i+9))}`); put({img:await snap(),secs:1/15});} 
await sleep(300); await js(`document.getElementById('i').textContent='';add('u',${JSON.stringify(ask)})`); await show(300);
spawn('bash',[D+'go.sh'],{stdio:'ignore',detached:true}).unref(); fs.writeFileSync(D+'session.txt',''); fs.writeFileSync(D+'session.err','');
const words=n=>({list_projects:'Lists my projects',get_project:'Looks at the project',list_connections:'Looks at what is connected',get_component:'Reads how a step works',find_components:'Looks for ready-made steps',look_up_values:'Looks up the real names',add_steps:'Adds the steps',update_step:'Changes a step',remove_step:'Takes a step out',try_agent:'Tries the agent',check_project:'Checks the project',check_job:'Waits for the result',read_guide:'Reads the guide',preview_data:'Looks at the messages',list_schedules:'Looks at the schedules'}[n]||n.replace(/_/g,' '));
const called={}; let at0=0, stage='c-ask', over=false, t0=Date.now(); const go=async(b)=>{ if(stage!==b){ put({busy:false}); stage=b; await beat(b,'Claude Code + Dagster Designer'); put({busy:true}); } };
await go('c-look');
while(!over && Date.now()-t0<230000){ const L=fs.readFileSync(D+'session.txt','utf8').split('\n').slice(0,-1);
  for(;at0<L.length;at0++){ let e; try{e=JSON.parse(L[at0].slice(L[at0].indexOf(' ')+1))}catch{continue}
    const cs=Array.isArray(e.message?.content)?e.message.content:[];
    for(const c of cs){ if(c.type==='text'&&e.type==='assistant'){ const last=/try_agent|check_job/.test(Object.values(called).at(-1)||''); if(last) await go('c-answer'); await js(`say(${JSON.stringify(c.text)})`); put({img:await snap(),secs:1.2}); }
      if(c.type==='tool_use'){ const n=c.name.split('__').at(-1); called[c.id]=n; if(n==='add_steps') await go('c-build'); if(n==='try_agent') await go('c-try'); await js(`use(${JSON.stringify(c.id)},${JSON.stringify(words(n))})`); put({img:await snap(),secs:0.5}); }
      if(c.type==='tool_result'){ const n=called[c.tool_use_id], s=JSON.stringify(c.content)||''; const bad=/broke the project|reverted/.test(s); const t=bad?"That didn't load, so Designer put it back.":c.is_error?"That didn't work.":n==='add_steps'?'Added. The project still loads.':(n==='try_agent'||n==='check_job')?(/job_id/.test(s)?'Still working.':'Every step answered.'):''; await js(`got(${JSON.stringify(c.tool_use_id)},${JSON.stringify(t)})`); if(n==='add_steps'||n==='update_step'){ await sleep(2500); await inn("document.querySelector('.react-flow__controls-fitview')?.click()"); await sleep(900);} put({img:await snap(),secs:0.8}); } }
    if(e.type==='result') over=true; }
  if(!over){ await sleep(800); put({img:await snap(),secs:0.12}); } }
put({busy:false}); await sleep(800); await show(300); console.log('over',over,Math.round((Date.now()-t0)/1000));
