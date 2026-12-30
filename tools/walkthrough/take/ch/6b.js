await open1('/^Alerts$/'); await sleep(500);
await beat('l-publish','Publish to Dagster+'); await press('/^Publish/','button',{rest:1,after:2500}); await tidy(); await show(400);
await beat('l-ways','Publish to Dagster+'); await ring('/^Through GitHub/','[role=dialog] label',{ms:4000}).catch(()=>{}); await ring('/^Straight from this computer/','[role=dialog] label',{ms:4000}).catch(()=>{}); await show(100);
await beat('l-keys','Publish to Dagster+'); await ring('/^Send its keys/','[role=dialog] label',{ms:4000}).catch(()=>{}); await show(100);
