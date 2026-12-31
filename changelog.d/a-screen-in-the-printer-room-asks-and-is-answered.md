---
type: feature
scope: core-scan
date: 2026-12-30
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
---
An old laptop in the printer room can now show every printer and ask what it needs. The same question is on your phone and on the machine's page, and one answer closes it everywhere.

## docs

**A screen in the printer room.** Put an old laptop or tablet where your printers are. It shows each printer's name, what it prints, how long is left and what is loaded, large enough to read from across the room. When a machine or your assistant has a question, it fills the screen: one sentence and big buttons. The same question is in your notifications, under **Questions from the machines** and on the machine's own page. Whoever answers first answers for everyone, and the question closes everywhere.

1. On your phone or computer, open **Configuration → Devices → Stations**. Type a name for the address, `printer-room` say, and open that link on the laptop.
2. The laptop shows a code. Type it under **Approve a screen**. Nobody signs in on the laptop.
3. Open the station's address on your own computer, open **Station settings** from the ⋯ button and choose **Printer room**. You can also set when it dims, its sound and its camera there.
4. Back in **Stations**, press **What it may answer** beside the screen. It may always say what a person sees. Heating or feeding, starting a print and answering approval requests stay off until you tick them. Anyone who can reach the screen can press what you allow.
5. In the laptop's own settings, set sleep and the screen's timeout to Never, and have its browser open the address when it starts. Chrome and Edge do it full screen with `--kiosk <address>`; add `--autoplay-policy=no-user-gesture-required` to hear the sound without touching the screen first.

If a question asks for a spool, press **Show it to the camera** and hold up its label or barcode, or scan it with a plugged-in scanner. The screen says what it read before anything is sent. A camera that does not focus up close reads better from a bit further away. The camera is off again after one code.

If the laptop loses its connection it says **No contact since 14:32** and shows none of what it last knew. It comes back by itself, also after a power cut. **Stop this screen** in Stations takes its access away at once.

**Your assistant can ask too.** It asks in plain words, with up to eight answers, and reads back what was answered and by whom, or that nobody did. It can never answer. A question from it says **From an assistant**.
