await send('Page.navigate',{url:'http://localhost:5199/'}); await sleep(3500);
await beat('home','Home'); await press('/^Open an existing project/',null,{rest:1}); await press('/^Copper and Clay/','button,li,div[role=button]',{after:4000});
await tidy(); await show(300);
await beat('agents','Copper and Clay'); await press('/^Agents$/',null,{after:2500}); await tidy();
await beat('pick','Agents'); await press('/^Bring over a scheduled/',null,{rest:1,after:2500});
await beat('found','Agents › Bring over a scheduled task'); await ring('/^Morning shop brief/','button',{w:560,h:40}); await press('/Look at Morning shop brief/',null,{after:1500}); await tidy();
await beat('words','Agents › Bring over a scheduled task'); await ring('/./','textarea');
await beat('who','Agents › Bring over a scheduled task'); await scroll('/^Who does the work/',110,'legend'); await ring('/^An agent in this project/','label'); 
await beat('when','Agents › Bring over a scheduled task'); await scroll('/^Run it by itself/',200,'label'); await ring('/^Keep each day apart/','label'); await press('/^Continue$/',null,{after:3500,ms:30000}); await tidy();
