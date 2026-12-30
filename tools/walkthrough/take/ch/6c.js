await js("location.href='http://localhost:3000/asset-groups'"); await sleep(5000); await js("[...document.querySelectorAll('button')].find(b=>/^Skip$/.test(b.innerText.trim()))?.click()"); await sleep(1000);
await js("location.href='http://localhost:5199/'"); await sleep(2500);
await open1('/^Map$/'); await sleep(1500); await js("window.open=()=>null");
await beat('l-dagster','Map'); await press('/^Dagster UI/','button',{rest:1,after:900});
await js("location.href='http://localhost:3000/asset-groups?expanded=agents%2Cknowledge%2Cshop'"); await sleep(6500); await js("[...document.querySelectorAll('button')].find(b=>/^Skip$/.test(b.innerText.trim()))?.click()"); await sleep(600); await show(400);
console.log(await js("location.href"));
