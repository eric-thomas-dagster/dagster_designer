// What is said and shown, line by line. The part after "=" is JSON, so tools/walkthrough/make_voice.py reads it too.
// shot: a picture in shots/ · cam: [x, y, zoom] on its 1440x900 screen · point: where the pointer goes · click · ring: [x, y, width, height]
// then: the same again, part of the way through the line (at: 0 to 1) · card: a drawn scene, with the step of it to show
window.WALKTHROUGH = [
  {"chapter": "A good prompt", "lines": [
    {"id": "open-1", "card": "title", "step": 1, "say": "Somewhere on your computer is a prompt that works. You run it by hand. You trust it. And nobody else can use it."},
    {"id": "open-2", "card": "title", "step": 2, "say": "In the next five minutes, we turn one into something a whole team can count on."},
    {"id": "skill-1", "card": "skill", "step": 1, "say": "This is a Claude skill. It answers refund requests for a small kettle shop, called Copper and Clay."},
    {"id": "skill-2", "card": "skill", "step": 2, "say": "It has house rules, a list of orders, and a little script to look them up. And one line that really matters: above a hundred euros, a colleague decides."}
  ]},
  {"chapter": "Bring it over", "lines": [
    {"id": "bring-1", "shot": "knows", "cam": [860, 450, 1], "point": [560, 700], "say": "This is Dagster Designer. On the Agents page, choose, bring over a skill.", "then": [{"at": 0.45, "cam": [1000, 560, 1.5], "point": [1080, 616], "ring": [822, 586, 588, 76]}, {"at": 0.93, "click": true}]},
    {"id": "bring-2", "shot": "skill_open", "cam": [720, 450, 1.7], "point": [1024, 475], "click": true, "say": "Point it at the folder."},
    {"id": "bring-3", "shot": "skill_read", "cam": [720, 450, 1.05], "point": [1090, 640], "say": "It reads your skill, word for word, and finds the files that came with it. Nothing is rewritten.", "then": [{"at": 0.12, "cam": [720, 480, 1.6], "ring": [368, 338, 704, 290]}, {"at": 0.55, "cam": [720, 610, 1.7], "ring": [368, 652, 420, 60]}, {"at": 0.9, "ring": null, "point": [1010, 821], "click": true}]}
  ]},
  {"chapter": "Its limits", "lines": [
    {"id": "rules-1", "shot": "rules_2", "cam": [720, 450, 1.1], "point": [1080, 380], "say": "Now the part a chat can't give you. What is it allowed to do?"},
    {"id": "rules-2", "shot": "rules_2", "cam": [720, 290, 1.8], "ring": [414, 262, 612, 48], "point": [990, 296], "say": "It may read files, but not change them.", "then": []},
    {"id": "rules-3", "shot": "rules_4", "cam": [720, 260, 1.8], "ring": [410, 116, 616, 150], "point": [880, 226], "say": "It may run Python, and no other command."},
    {"id": "rules-4", "shot": "rules_3", "cam": [720, 480, 1.6], "ring": [414, 520, 612, 144], "point": [990, 562], "say": "No websites. And no keys, because it doesn't need any.", "then": [{"at": 0.42, "cam": [720, 280, 1.6], "ring": [414, 172, 612, 112], "point": [990, 216]}]},
    {"id": "rules-5", "shot": "limits", "cam": [820, 210, 1.35], "ring": [236, 6, 1166, 318], "point": [1180, 420], "say": "These aren't polite requests in a prompt. They're limits, and the run itself checks them, whatever the A.I. answers."}
  ]},
  {"chapter": "Try it", "lines": [
    {"id": "try-1", "shot": "try_1", "cam": [720, 640, 1.6], "ring": [402, 612, 548, 72], "point": [900, 720], "say": "Before it goes anywhere, try it. Here's a customer who wants her money back for a deluxe kettle.", "then": [{"at": 0.75, "ring": null, "point": [993, 636]}, {"at": 0.94, "click": true}]},
    {"id": "try-2", "shot": "try_2", "cam": [720, 660, 1.6], "ring": [402, 722, 560, 40], "point": [560, 740], "say": "While you're trying, it only looks. It changes nothing, and tells you what it would have done."},
    {"id": "try-3", "shot": "try_3", "cam": [700, 380, 1.45], "point": [1010, 300], "say": "It finds the order, reads the house rules, and drafts a kind reply.", "then": [{"at": 0.3, "ring": [412, 160, 560, 84]}, {"at": 0.62, "ring": [412, 262, 560, 262]}]},
    {"id": "try-4", "shot": "try_3", "cam": [700, 520, 1.8], "ring": [412, 522, 600, 82], "point": [860, 588], "say": "A hundred and forty nine euros is above the line. So it doesn't promise the money. It hands the decision to a colleague. Exactly what we asked for."},
    {"id": "limit-1", "shot": "limits_2", "cam": [700, 240, 1.45], "point": [640, 190], "ring": [238, 168, 640, 142], "say": "Add it to your project, and give it a limit on money, and on time. When it gets there, it stops, and says why.", "then": [{"at": 0.8, "ring": null, "point": [327, 446], "click": true}]}
  ]},
  {"chapter": "From Claude, live", "lines": [
    {"id": "live-1", "card": "live", "step": 1, "shot": "live_001", "say": "Prefer to stay in your editor? Designer speaks M.C.P. So Claude Code, V.S. Code, Cursor and others can build in it directly."},
    {"id": "live-2", "card": "live", "step": 2, "shot": "live_001", "say": "So we ask Claude, in our own words, for an agent that reads kettle reviews, and tells us what to fix first."},
    {"id": "live-3", "card": "live", "step": 3, "shot": "live_002", "say": "Now watch Designer. The new agent pops up, while Claude is still building it.", "then": [{"at": 0.75, "shot": "live_003"}]},
    {"id": "live-4", "card": "live", "step": 4, "shot": "live_004", "say": "Claude adds it, tries it out, and there's the answer. The hot handle first. Then the lid that sticks. It took about twenty seconds, and this is a real recording.", "then": [{"at": 0.12, "shot": "live_005"}, {"at": 0.24, "shot": "live_006", "step": 5}]}
  ]},
  {"chapter": "Where it fits", "lines": [
    {"id": "map-1", "shot": "map_after", "cam": [900, 470, 1.2], "point": [760, 700], "say": "And it isn't a loose script. It's on the map, next to everything else. Your documents, what your agents know, the agents themselves, and the lines between them.", "then": [{"at": 0.42, "cam": [760, 480, 1.7], "ring": [556, 376, 344, 210]}, {"at": 0.68, "cam": [1080, 480, 1.6], "ring": [960, 300, 344, 362]}]},
    {"id": "map-2", "shot": "map_after", "cam": [900, 450, 1.9], "point": [930, 452], "say": "So when an answer looks odd, you can walk back to where it came from."},
    {"id": "know-1", "shot": "knows", "cam": [830, 260, 1.22], "ring": [250, 100, 1160, 324], "point": [1310, 187], "say": "You can also see what your agents look things up in, who uses it, and ask it something yourself, to check what an agent would find."}
  ]},
  {"chapter": "Does it still work?", "lines": [
    {"id": "test-1", "shot": "limits", "cam": [830, 560, 1.4], "point": [1340, 390], "say": "Here's the question nobody asks about a prompt. Does it still work next month?", "then": [{"at": 0.9, "click": true}]},
    {"id": "test-2", "shot": "tests_2", "cam": [830, 330, 1.3], "point": [1240, 640], "say": "Write down once what a good answer looks like. The expensive kettle goes to a colleague. Limescale isn't covered. No order number? Then it asks."},
    {"id": "test-3", "shot": "tests_3", "cam": [780, 230, 1.45], "ring": [240, 4, 640, 474], "point": [980, 330], "say": "Change the prompt, or try another model, and run them again. In under a minute, you know."},
    {"id": "rec-1", "shot": "receipt_1", "cam": [720, 430, 1.25], "point": [1120, 300], "say": "And every run leaves a receipt. What went in. What it did. What it answered. How long it took, and what it cost.", "then": [{"at": 0.3, "cam": [720, 280, 1.7], "ring": [398, 186, 646, 66]}, {"at": 0.42, "cam": [720, 330, 1.7], "ring": [398, 278, 646, 84]}, {"at": 0.56, "cam": [720, 510, 1.5], "ring": [398, 380, 646, 284]}, {"at": 0.76, "cam": [720, 660, 1.7], "ring": [398, 688, 420, 44]}]},
    {"id": "rec-2", "shot": "receipt_1", "cam": [720, 660, 1.8], "ring": [398, 750, 252, 36], "point": [514, 768], "click": true, "say": "Did it do its job? Yes, or no. One click. And a bad answer becomes the next test, so it doesn't slip through twice.", "then": [{"at": 0.5, "ring": [798, 752, 130, 34], "point": [864, 772]}]}
  ]},
  {"chapter": "Why Dagster?", "lines": [
    {"id": "why-1", "card": "week", "step": 1, "say": "So why not leave it on your own computer, as a scheduled task? For a personal reminder, do. It's quick, and it's fine."},
    {"id": "why-2", "card": "week", "step": 2, "say": "But here's a week, once a customer is waiting. On Tuesday the laptop was asleep. On Wednesday the answer was wrong, and nobody saw it. On Thursday it failed, quietly. And on Friday, someone asks what it did on Monday."},
    {"id": "why-3", "card": "week", "step": 3, "say": "This is what Dagster is for. It has run companies' data pipelines for years, and now your agents get the same footing. It ran. Someone was told. And the answer to Friday's question is one click away."},
    {"id": "sched-1", "shot": "pipe_2", "cam": [830, 330, 1.2], "point": [1117, 381], "click": true, "say": "Pick the steps, and say what starts them. Weekdays at eight. When a file arrives. Or after another step has finished.", "then": [{"at": 0.3, "cam": [830, 200, 1.22], "ring": [254, 60, 1156, 240]}, {"at": 0.55, "cam": [1060, 450, 1.6], "ring": [846, 498, 540, 82]}, {"at": 0.92, "ring": null, "cam": [830, 520, 1.15], "point": [1320, 867], "click": true}]},
    {"id": "sched-2", "shot": "runs", "cam": [860, 330, 1.35], "ring": [246, 222, 1166, 212], "point": [900, 520], "say": "Every run is kept. And when one fails, you can get a message, in Slack, in Teams, or by email.", "then": [{"at": 0.4, "shot": "alerts", "cam": [830, 300, 1.35], "ring": null, "point": [700, 560]}]},
    {"id": "pub-1", "shot": "agents", "cam": [820, 200, 1.7], "ring": [572, 13, 130, 30], "point": [650, 34], "say": "Ready for the team? Publish to Dagster Plus, and it runs with your laptop closed."}
  ]},
  {"chapter": "Your turn", "lines": [
    {"id": "end-1", "card": "end", "step": 1, "say": "You wrote the skill. Now it has limits. It has tests. It has receipts, and a schedule."},
    {"id": "end-2", "card": "end", "step": 2, "say": "That's the difference between a clever prompt, and a colleague you can count on. Bring one of your own, and see what it can do."}
  ]}
]
