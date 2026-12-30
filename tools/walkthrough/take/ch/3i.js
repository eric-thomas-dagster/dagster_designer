await beat('s-agent','Agents › New agent'); await press('/^Make a new agent/','[role=dialog] button',{rest:1,after:3000}); await tidy(); await show(400);
console.log(await js("(document.querySelector('[role=dialog]')||document.body).innerText.slice(0,4500)"));
