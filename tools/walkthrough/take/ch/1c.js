await click('/^Map$/'); await sleep(2000); await tidy();
await beat('onmap','Map'); await ring('/^morning_shop_brief/',null,{w:170,h:90,ms:9000}).catch(()=>{});
await beat('run','Agents'); await press('/^Agents$/',null,{after:2500}); await tidy(); await press('/^Run$/',null,{after:1500}); await until("[...document.querySelectorAll('button')].some(b=>/^Run$/.test(b.innerText.trim())&&!b.disabled&&b.offsetParent)&&/Run finished|finished|succeeded|worked/i.test(document.body.innerText)",60000); await sleep(1500); await show(300);
await beat('clock','Schedules & triggers'); await press('/^Schedules & triggers$/',null,{after:3000}); await tidy(); await press('/^Off$/','[role=switch],button,label',{rest:1,after:3500}); 
