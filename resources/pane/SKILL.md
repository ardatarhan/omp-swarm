---
name: swarm-pane
description: Use when coordinating an active OMP Swarm with assignments, outcome groups or screenshots.
license: MIT
---

# Plan the overview as coordinator

OMP builds the overview from public board data. Use the goal's language for the title, assignments and posts. For Turkish goals write in Turkish. Keep worker names and identifiers unchanged.

- For visible UI changes, check `swarm({action:"status"})` for a screenshot directory. If available and permitted, give that path to the worker taking screenshots. Request comparable views without sensitive content. Save each as a distinct PNG, JPEG or WebP (at most 8 MiB) in that directory. Report it on its own board line: `Screenshot: <absolute path> | <caption up to 80 characters>`.
- The monitor joins automatically. Only if the user explicitly requests a narrator, add it after assigning real work: `swarm({action:"add",name:"narrator"})`. Neither observer counts as a worker.
- After dispatch, set the public plan. Example: `swarm({action:"plan",plan:{goal:{title:"Aramayı düzelt",line:"Türkçe karakterlerle arama yapılabilsin"},tasks:{dev:"Girdiyi normalleştir",qa:"Arama sonuçlarını doğrula"},threads:[{id:"search",title:"Arama",goal:"Tüm eşleşmeleri bul",tasks:["dev","qa"]}]}})`.
- Group outcomes in 1–6 threads with stable, unique IDs matching `[a-z0-9-]{1,40}`. Include only workers assigned to this task, not teammates on standby from earlier tasks. Use each worker's exact name once in `tasks` and in exactly one thread. Refresh the plan when assignments or the goal change. Leave progress and blockers to public posts. OMP writes the files.
