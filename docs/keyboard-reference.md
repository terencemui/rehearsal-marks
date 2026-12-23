# Keyboard reference

> **No longer surfaced in the app.** This document used to be rendered inside
> Help; Help is removed (T85, spec #195), so no page shows it, and the test that
> held it to the real key handlers went with it. The keys below are still the
> app's behaviour — this file is now their only record.

Two surfaces play a recording, and both are keyboard-operable: the **practice
surface** — a recording played back, from the public gallery or from a project's
own page — and the **Markings page**, where a project's owner authors what it
carries. Playback is the same on both, and read-only on both: a student
practising never changes the recording. The keys that place and correct a marker
exist only on the page where a marker may be changed.

## The practice surface

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` / `→` | Seek ∓5 seconds |
| `↑` / `↓` | Jump to the previous / next marker, wrapping at the ends |
| Click a marker row | Jump to it |
| Click a movement header | Jump to that movement's start |

Markers are labeled A, B, C… by time order, restarting at A within each
movement. Jumping never selects a marker and never interrupts playback. Labels
continue past `Z` (`AA`, `AB`, …), and the arrow keys reach every marker. While
playing, pressing `↑` within 1.5 seconds after a marker steps back to the marker
before it (skipping markers that share its instant as a group and wrapping from
the first to the last); beyond 1.5 seconds it returns to the marker just passed.
While paused, `↑` jumps to the last marker more than 50ms before the playhead.
Holding a handled playback key does not repeat its action or scroll the page.

## The Markings page

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` / `→` | Seek ∓5 seconds |
| `↑` / `↓` | Jump to the previous / next marker, wrapping at the ends |
| `M` | Place a marker at the playhead |
| `[` / `]` | Nudge the row the playhead is on a tenth of a second earlier / later |
| Click a marker row | Jump to it |
| Click the time in a movement header | Jump to that movement's start |

`M` places a marker where the recording is and touches nothing else: the marker
falls at the playhead, and the recording plays on. The same act has a control
beside the markers heading, **Add marker**, for a pointer. A movement boundary
is placed by ear the same way — **Add movement** — and has no key of its own.

`[` and `]` move the row the recording is on a tenth of a second earlier or
later; hold `Shift` for a whole second. The row is the playhead's: the marker
the recording has last passed, or the boundary it is sitting on — and a boundary
wins when one is under the playhead, whether or not a mark stands there too. So
the block of controls is wherever the recording is, with nothing to click to
begin, and the mark `M` has just made is the mark it is on. It holds still while
the caret is in one of the row's own fields — the time, or the name beside the
label — so the recording cannot take the field away mid-entry, and follows the
playhead again once no caret is in a field of that row.

A correction moves the recording to the time it writes: a nudge, or a committed
typed time, puts the playhead on the new value — mark and boundary alike — so
the row stays under the correction that moved it, and the change is heard at
once. Nothing else about playback moves, so the recording keeps playing, or
stays paused, exactly as it was. The exact time is typed into the row itself, in
the slot its clock reads in; the four controls under it make the same division
for a pointer, as **Add marker** is the pointer's `M`: `−0.5s` and `+0.5s`
outboard, `−0.1s` and `+0.1s` between them — a half second in one press, where
the tenth takes five — and the tenths stay tenths whatever is held. Hold `Shift`
and the halves become the whole second the keys take, reading `−1s` and `+1s`
while it is down: the label is the step, so no control can show a second and
take a half.

This page's `↑` and `↓` are the practice surface's, and they reach a marker the
same way: the jump moves the playhead to it, and the playhead is what decides
the row. The walk is over markers only, so a movement's boundary is reached by
clicking the time in its header, by the playhead sitting on it, or by letting
the recording play into it. Before the first marker, and with no boundary under
the playhead, `[` and `]` have no row to act on and do nothing. A typed alias or
time is committed when the field is left, which `Enter` does.

## Keys the browser keeps

Play, pause, and volume come from the recording's own controls on both surfaces.
`Alt`+arrows are the browser's again — the marker nudge that used to claim them
is gone — and `Shift`+arrows stay the browser's too (scroll, selection). `M` is
a plain chord for the same reason: `⌘M` minimises the window.

## Clicking and tabbing into the recording

Clicking the embedded recording with a pointer returns focus to the page so the
app's shortcuts keep working with no further click: on a play/pause toggle
focus returns at once, and after opening the settings menu, toggling captions,
adjusting volume, or scrubbing it returns once the pointer leaves the recording
so the click or drag is not interrupted.

Tabbing into the recording with `Tab` or `Shift+Tab` leaves focus inside the
embed so its own buttons remain keyboard-operable, and the app's shortcuts do
not fire until focus tabs back out to the page. The embed is built with
YouTube's own single-key shortcuts disabled (`disablekb: 1`), so a key that
reaches the embed cannot mute or scrub the recording on its own.
