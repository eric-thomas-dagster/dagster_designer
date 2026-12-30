await click('/^Agents$/'); await sleep(2500); await tidy(); await js("document.querySelectorAll('*').forEach(e=>e.scrollTop&&(e.scrollTop=0))");
await beat('g-open','Agents'); await press('/^Details$/',null,{rest:1,after:3000}); await tidy();
await beat('g-list','Agents › Morning shop brief'); await scroll('/^What it’s allowed to do$/',110); await ring('/^Instructions are requests/'); 
await beat('g-set','Agents › Morning shop brief'); await press('/^Set limits$/',null,{after:1200}); console.log(await js("[...document.querySelectorAll('input,select')].filter(e=>e.offsetParent).map(e=>e.tagName+'|'+(e.labels?.[0]?.innerText||e.ariaLabel||e.placeholder)).join('\\n')"));
