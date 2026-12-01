# Project icon sources

The 64 project icons in [project-icon-model.js](project-icon-model.js) use the official [Lucide 0.468.0](https://github.com/lucide-icons/lucide/tree/0.468.0/icons) catalog, fixed to commit `f12b0de177fbc2a6795e99be065887e72b237123`. Existing VibeDays IDs and English/Chinese labels are unchanged.

Lucide is ISC licensed and includes Feather-derived work under MIT. Both complete copyright and permission notices are included in the runtime catalog above and [project-icons.LICENSE.txt](project-icons.LICENSE.txt), so source-based runtime distribution retains attribution even without this documentation. Upstream notices: [Lucide at the pinned commit](https://github.com/lucide-icons/lucide/blob/f12b0de177fbc2a6795e99be065887e72b237123/LICENSE) and [Feather v4.29.2](https://github.com/feathericons/feather/blob/v4.29.2/LICENSE).

## Local adaptation

Official 24×24 geometry is converted into one fixed path per icon: line, polyline, rounded rectangle, circle and ellipse primitives become equivalent path subpaths. An initial relative move in each original path becomes absolute before concatenation; implicit relative line pairs after that move receive an explicit `l`, preserving their original coordinates. All other commands retain their original values. The palette's four filled half-unit dots become outline circles whose 2-unit stroke already covers the center. No icon is redrawn or stretched. Rendering retains Lucide's round caps/joins, 2-unit stroke and currentColor. Browser and server use the same bounded catalog; there is no runtime fetch, package, SVG parsing, external reference, or user/model SVG input. The runtime helpers and identity rules are unchanged.

## Catalog mapping

The hashes identify the exact official SVG source used before normalization.

| Stable ID | Official SVG | SHA-256 |
| --- | --- | --- |
| folder | [folder.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/folder.svg) | `f0d92b94b797a8ab7d4c4ae33c3236c47f64068351b4e14bdb5014ee42898a39` |
| code | [code-xml.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/code-xml.svg) | `a6d2110227be375be21da7324d3c09262c1bf019d06bdeab356d515342ab7cce` |
| terminal | [square-terminal.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/square-terminal.svg) | `1fd2b783881ed8b0675995910fe98625789119e390420931eca6ddbc91c17932` |
| window | [panels-top-left.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/panels-top-left.svg) | `321a2a5500f2b814a2e62eb73c4b01dc65c7334fe2e6f7d77517239383e26bb1` |
| globe | [globe.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/globe.svg) | `82c6b8fa0b8e8d775ec9becd86f74a4e50bff7bee4c81f7362de45348504f14d` |
| database | [database.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/database.svg) | `471eb14bc8d144896a82dfc4aa9daf350f769f0896f4bef33e50aabdbb51130d` |
| server | [server.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/server.svg) | `f7bea54b609dc488f3b848995014041846b2443fd2a880653e9e583d7a034f61` |
| cpu | [cpu.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/cpu.svg) | `6fb8cf8edbbbaa4b6a47ddbcc6879e8d2166613c663b93db0ac1fde566515362` |
| circuit | [circuit-board.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/circuit-board.svg) | `30abef5cc7eaa8fe6121ae4a281c0144cb47e5b73d4ef6b265634c85757f4a66` |
| network | [network.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/network.svg) | `626be730feea1e5ea7539fbf78b4a3fcb927ce5d7dc43364f2216908672ac792` |
| bot | [bot.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/bot.svg) | `e46fe72fc5b33d7a17b0112df85da9ded851860312e8353f4fe23d87a4ce77f5` |
| sparkles | [sparkles.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/sparkles.svg) | `cc8061ee31c43138e081522260d2ddd35465dfb2a4435fddd3d9857952d7231e` |
| brain | [brain.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/brain.svg) | `8c07e052620014d2beb9b646f2056a1c4655ff635087c4197b63cc0df9c17440` |
| flask | [flask-conical.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/flask-conical.svg) | `a2ce857c159bef4c128a6d9f0b6dcbd6504ecf1a2a670ee220efd14fd032b561` |
| atom | [atom.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/atom.svg) | `9ac2f48402368cb4e4db5c59371698a86f35598c8b8076411bfdfdd63550ffd8` |
| microscope | [microscope.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/microscope.svg) | `72fab65c4fdd0a7d784485dc7aaa8bf8c4fba9a4dc9ae38a6538e58bdd8b5f42` |
| chart | [chart-column-increasing.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/chart-column-increasing.svg) | `3c20178ab3fd13fa06176f1e391b50d68bdca07f8116913eb7918fb8d028d524` |
| trend | [trending-up.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/trending-up.svg) | `eb0cd0a65b531010a2361e51d7c0dee3b68ffb01bebfd6d60adf60716ffe6e10` |
| calculator | [calculator.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/calculator.svg) | `a6b191250b1ffabdf9fc9536662309f1b0f65336aa681d75bae9f1708baaefd0` |
| book | [book.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/book.svg) | `1a94c0af6224104124e873af2f6ba73d5a17dc536360a03cdb826eab858826a5` |
| notebook | [notebook.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/notebook.svg) | `03c9f3fa8ead15c1f64c7dd4269d4c0376d1e88f7c534acbbb716f2995942821` |
| document | [file-text.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/file-text.svg) | `486fab70d8ad3cdc69b5ff9b6c356a58d41fcc4c885359cbf9d6e088a7c47f70` |
| pen | [pen-line.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/pen-line.svg) | `365fc90a29062a5d7e3245ca449eafbe0733b7cebf53f267c48c9110f87f6796` |
| feather | [feather.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/feather.svg) | `786fc43f23f3cf1472c06b9bef9dc54ab9c4e66200babddbc4884be39e3589fa` |
| palette | [palette.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/palette.svg) | `fbe81d6b4e00ee35dfc9100ddeaaee72e2e1aeb4acb16568b768c316588d104d` |
| brush | [paintbrush.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/paintbrush.svg) | `b0a958ba9889f89c40df6e1c168b8a7aa20f6309780e795c5bce00a4bc11bff6` |
| layers | [layers.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/layers.svg) | `ce16d0a955e3581cda17f6b2fd5c5bc2034b405f9cecc31c8ebb8495b4afc1bb` |
| shapes | [shapes.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/shapes.svg) | `480e2301a977f7f2fc7133c330f48d8318b5fd3761b27a9c582997eb5aa47f1f` |
| camera | [camera.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/camera.svg) | `f48b4e6cb69c736630202728ed0fd41d8dbe3f2b743a644eaf58a69099dcb6d2` |
| film | [film.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/film.svg) | `85cfa80821b34f512bd401a1249957c9f2f612497602ecc31dff39517823ee52` |
| music | [music-2.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/music-2.svg) | `fd3e51e40de1d9c5b1872030467fc1e181592072c3a70854133e060b134c3661` |
| headphones | [headphones.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/headphones.svg) | `7719585dafa921805aefc21fc3262bbcc621507610a653b84e1632236650b35a` |
| microphone | [mic.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/mic.svg) | `2db62a8268f7a16f0bd0f062ccd21ec4a3733d19a9d88f5332798b4ce437b757` |
| chat | [message-circle.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/message-circle.svg) | `a9bd7a3e24bf81c598974bda992d0d363dd0996d0f14ecbe9986e03a07068884` |
| mail | [mail.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/mail.svg) | `fc5396c50d0cecd4273e1f6cf533827a0d06b9dc3867d52d8031133561d2536a` |
| calendar | [calendar-days.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/calendar-days.svg) | `b7be7b5d7ec5d391cb45e30d35782321bdf108b91c939bf4f42885754177c80b` |
| clock | [clock-3.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/clock-3.svg) | `21007df4799ad0c90e1833e35abc4fab1a7efe19f8bf7b63bbb61dd63360c405` |
| checklist | [list-todo.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/list-todo.svg) | `d52747058c160ccba4880b2edf8c1e712e2ba8703db71973346bc5f449becd63` |
| target | [target.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/target.svg) | `96a6b16628825a1a207a77e9a5818f74c3e74ea3664783ff5c2a44e6347b90df` |
| flag | [flag.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/flag.svg) | `73d58bafed0501f646bdbb015cbb4de22142836f7ff1f60c1c6bd3b0b72d81db` |
| compass | [compass.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/compass.svg) | `554b51f38db4af3c7a3a603ce9fc3786d32fe20eb9e3226ec41e7b5fdcbb2b68` |
| map | [map.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/map.svg) | `41300a8ef2c2a4cf36ec3f8a730bcb4754543889eb23b98e7435de7a0757752d` |
| plane | [plane.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/plane.svg) | `4c775a62a524be78fe20aed8544933d4bd3802c5eca17cd6923509f87671d6d6` |
| home | [house.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/house.svg) | `1d3bb0587b8ffbe5e59de3436f880785c3eec7911bd06aabd7932195448b120b` |
| building | [building-2.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/building-2.svg) | `dc6cec6c483ea72d8fda92f582d2528f0fdfa0873c877e676582500a1a172e4d` |
| briefcase | [briefcase-business.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/briefcase-business.svg) | `98388a2bf7b9d102d77772d125d26f59ea3bed0d8573a5fc8907003099ae9a54` |
| users | [users-round.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/users-round.svg) | `8b41ee3ada1609e25a410d64056aa333952cf27d770f0c379a100065270de7f7` |
| heart | [heart.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/heart.svg) | `57e0f565e829c6f0531251ad0998c6fe6b8c54ec3149b37c1921ccc5cdba7838` |
| activity | [activity.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/activity.svg) | `050fbcda05e13c2051cf857683645e19c6b180861ef4d0cc28a6f09ba1ea1666` |
| leaf | [leaf.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/leaf.svg) | `a6cd15ecfaed579da29311eedc19302209e82515be83bfeca114183b0318a56f` |
| sun | [sun.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/sun.svg) | `a3955c8b0425fcc5c9ba12d2bdd77fe53b2cd5dd05e7742a56f342e996fb2ef8` |
| moon | [moon.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/moon.svg) | `47503477c9c6848eeaff01c324093e1a04a7d264220f580662d92f229eaa428e` |
| star | [star.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/star.svg) | `c59da86b889569387db28e69ad00a89f96af22863ad9eea9aa12c4876a14338c` |
| lightbulb | [lightbulb.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/lightbulb.svg) | `e33bbec15b1e64cca958e086850f951c0dc2201cd5778bb3695fda3cb6ea457d` |
| puzzle | [puzzle.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/puzzle.svg) | `6d80d0c3b214c96945ed0f1c6ee0e4c4ea3911c6cc91c75751fdba08c31eab02` |
| gamepad | [gamepad-2.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/gamepad-2.svg) | `b0671de7afbebdafc4d655d867d9851947170b906fb187e749410039df867509` |
| shield | [shield-check.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/shield-check.svg) | `8d4fcdbde5bba4abb1a2f6fe53e37ceb6343a1d5449a9d88f6f97c1971d26c4e` |
| lock | [lock-keyhole.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/lock-keyhole.svg) | `fc0b8b7590d1d9e9bb0112c5c2e15a78ade0bfeca6d6f8c79fbbe149236d74be` |
| wrench | [wrench.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/wrench.svg) | `d853895a7473761df1b25882343a636dd7461c32aa161000f77534257b28b32e` |
| settings | [settings-2.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/settings-2.svg) | `461a8c978685f762e024c23647230f59f00bcae599a025645829435cadb6f3a4` |
| rocket | [rocket.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/rocket.svg) | `5b8ac212acc07d1f8637c98a808c28e99b271b437029d5f8be0a5c2de5abca63` |
| gift | [gift.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/gift.svg) | `309aa193e6eb24ca76ccf7b6ab28262eaa1f7d55b53ddb6b2d1af1129f965d37` |
| coffee | [coffee.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/coffee.svg) | `970595bdafac0df42c00b847d53fd00c2283ecc3b83881274de2aa7dbce2bbc8` |
| wallet | [wallet.svg](https://raw.githubusercontent.com/lucide-icons/lucide/f12b0de177fbc2a6795e99be065887e72b237123/icons/wallet.svg) | `76c9596f629a2abf9cfabb573452f3113ed7e9502c699aa811e630f156eb7556` |
