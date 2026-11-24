# User guide

ChoppyRemote shows a computer's real desktop (ChoppyMini or ChoppyPC) in a browser window and
sends your mouse and keyboard to it. On ChoppyPC it also has an app window for ChoppyMini.

## Opening it

- On ChoppyPC: application menu → **ChoppyRemote**, or run `choppyremote`. This opens the **app window**:
  the remote desktop in a window of its own, with the desktop's normal title bar and no browser tabs,
  address bar or menus. It is Firefox running a separate profile kept only for this window, so it
  does not touch your normal Firefox windows, tabs or settings.
- `choppyremote --chromium`, or the menu entry's *Open in a Chromium app window* action, does the
  same with Chromium.
- `choppyremote --browser`, or *Open in an ordinary browser window*, opens a normal Firefox
  window with tabs and menus.
- Or open https://choppymini.your-tailnet.ts.net:3590/ or https://choppypc-1.your-tailnet.ts.net:3590/
  in a browser on any allowed device: ChoppyPC, ChoppyMini, the MacBook, the iPhone or the Steam Deck.
  Both start at [Choose a computer](#choosing-a-computer). On a phone or the Deck, add the page to the
  home screen for a full-screen view.

The app window has its own taskbar entry with the ChoppyRemote icon, separate from Firefox.

In the Firefox app window the Alt key belongs to the remote desktop: tapping Alt does not open
Firefox's menu bar, and Alt+letter does not open Firefox menus. Other Firefox shortcuts such as
Ctrl+W and Ctrl+T still act on Firefox; use Special keys for those. The app window has its own
password store, separate from your normal Firefox.

If ChoppyMini cannot be reached, the launcher shows a desktop notification that says whether Tailscale
is disconnected here or ChoppyMini did not answer, and does not open a dead page.

The page asks for the **desktop password** and connects. The password is kept in the page's memory
only, so a dropped connection can be restored without asking again. It is forgotten when you press
Disconnect, close the window, or the server rejects it. The form is a normal password form, so the
browser's password manager can offer to save it; that is your choice, not something the page does.

## Choosing a computer

ChoppyMini and ChoppyPC know about each other. Opening either address starts at **Choose a
computer**, which lists both with what each one says right now:

| Note | Meaning |
|---|---|
| Ready | The computer answers and its desktop server is running. |
| Online, desktop not available | The computer answers, but nobody is logged in, or the desktop server is stopped. |
| Not allowed from this device | That computer's allowlist does not include this device. |
| Offline or asleep | No answer over Tailscale. |
| Locked out for about N min | Too many wrong passwords from this device. |
| This device | The computer you are using; it cannot control itself. |

**Connect** opens the desktop on this page; **Open** goes to the other computer's page, which connects
at once. Each computer asks for its own password. The same list opens from the computer's name at the
left of the toolbar, so you can switch while connected. Switching leaves the current desktop running.

The app window from the ChoppyPC launcher and "Open in separate window" skip the chooser and connect
directly. With only one computer configured there is no chooser, and **Connect when this page opens**
(Settings) decides whether the page connects by itself.

## The toolbar

| Control | What it does |
|---|---|
| Computer name | With more than one computer, a menu of them: switch to the other one. See [Choosing a computer](#choosing-a-computer). On a narrow screen it shows only the name. |
| Status | The real connection state, the remote resolution and the scale it is shown at, for example `Connected 2048×1280 · 63%`. |
| **Fit** | Default. Scales the desktop to the window and keeps its shape. Nothing is cropped or stretched. |
| **1:1** | Actual size: one remote pixel per page pixel. When the desktop is larger than the window, the view follows the pointer as in 2×, with the same margin around the edges. |
| **2×** | Zoom: twice the Fit size. The view follows the pointer: move it toward an edge of the window to see that edge of the desktop. Useful on small screens such as the Steam Deck or a phone. Pinch on a touchscreen zooms to any level up to 4×. |
| Fullscreen | The desktop takes the whole screen and the toolbar hides. Move the pointer to the top edge to bring the toolbar back. Esc leaves fullscreen. |
| Open in separate window | Shown only in an ordinary browser tab. Opens the remote desktop in a window of its own; see [Separate window](#separate-window). |
| Keyboard | Touch devices only: opens the phone's or tablet's own keyboard; what you type goes to the remote computer. Tap again to close it. |
| Cursor | Host cursor, Local cursor or Both. See [Mouse](#mouse). |
| Special keys | Key combinations sent to the remote computer. See [Keyboard](#keyboard). |
| Clipboard | Explicit copy in both directions. See [Clipboard](#clipboard). A dot on the button means text was copied on the remote computer. |
| Settings | Display mode, view-only, touch as a touchpad, connect on open, and connection details. |
| **Connect / Cancel / Disconnect** | Always says what a click will do. |

Resize, maximise and minimise with the normal window controls. The desktop rescales with the window
and the connection stays up. Browsers do not let a page set or remember window size and position.

### Display modes

1. **Fit to window** scales in the browser only.
2. **Actual size (1:1)** does not scale. It pans under the pointer like zoom, for mouse and touch.
3. **Zoom 2×** scales to twice the Fit size and pans under the pointer. A pinch on a touchscreen
   zooms to any level from Fit up to 4× the same way; the toolbar shows the percentage. Where the pointer is in the
   window is where it is on the desktop, so the whole desktop stays reachable without scrollbars, and
   clicks land on the pixel under the pointer. The last tenth of the window toward each edge already
   shows that edge of the desktop in full, with an empty margin around it, so corners are easy to
   see without pushing the pointer against the window's edge.
4. **Resize remote desktop** (Settings) asks the server to change its real resolution to match the
   window. ChoppyMini shares a physical monitor through x11vnc, which announces this feature and then
   refuses every request. The page checks the actual result, tells you, and goes back to Fit. The mode
   is kept for servers that do support it. It is not available while View only is on.

Your choice of Fit, 1:1 or 2× is remembered in the browser.

## Mouse

Click, double-click, right-click, drag and wheel go to ChoppyMini as you make them. Clicking the
desktop also gives it the keyboard.

In Fit mode a page pixel can cover more than one remote pixel, so the pointer is accurate to about one
page pixel. Use 1:1 for pixel-exact work.

The **Cursor** button in the toolbar chooses which cursor you see. The choice applies at once and is
remembered:

| Choice | Shows |
|---|---|
| Host cursor | The remote computer's real cursor, drawn into the picture at its true position and shape. It follows a moment behind your hand. Best with touch, where it shows where a tap will click. |
| Local cursor | A copy of the cursor's shape drawn here, where you point. Instant. The default. |
| Both | The real cursor, plus a small dot where you point. |

## Touch

On a touchscreen (the Steam Deck, a phone, a tablet) touch works like a laptop touchpad:

| Gesture | Does |
|---|---|
| Drag one finger | Moves the pointer from where it is, by the distance you move; quick strokes go further. Lift and stroke again to keep going, as on a touchpad. |
| Tap | Clicks where the pointer is (after a quarter of a second, in case a drag follows) |
| Tap twice | Double-click |
| Tap, then touch again and move | Drags with the left button held; lift to drop. Use this to drag files and images, for example out of Pegline. |
| Tap with two fingers | Right-click |
| Tap with three fingers | Middle click |
| Press and hold, then move | Also drags with the left button held. Some programs act on a long, still press first (Pegline opens annotation), so prefer tap-and-drag. |
| Drag two fingers | Scrolls |
| Pinch | Zooms this view, from Fit up to 4×, keeping the pointer in view. Pinch back to return to Fit. |

When zoomed, the view follows the pointer as it does for a mouse. Settings → **Touch works like a
touchpad** turns this off: then the pointer goes where you touch, and a one-finger drag holds the left
button. Pinch zooms the view in both settings.

## Keyboard

- **Who has the keyboard.** A blue line under the toolbar and the hint *Ctrl+Alt+Shift releases the
  keyboard* mean typing goes to ChoppyMini. Without the line, typing stays in this page.
- **Getting it back.** Press and release **Ctrl+Alt+Shift** together, or click anything in the toolbar.
- **Finnish keyboard.** Letters, å ä ö, and everything typed with Shift or AltGr (`@ £ $ € { [ ] } \ ~ |`)
  arrive as typed. Characters made with a dead key, such as `~` and `^`, are handled too.
- **Shortcuts the browser or system keeps.** Use **Special keys**:

  | Button | Sends | Typical use on ChoppyMini |
  |---|---|---|
  | Hold: Ctrl, Alt, Shift, Super | holds that key until pressed again | combinations with a click or another key |
  | Ctrl+Alt+Del | Ctrl+Alt+Delete | session dialog |
  | Esc, Tab, F11, PrtSc | that key | |
  | Alt+Tab | Alt+Tab | switch window |
  | Alt+F4 | Alt+F4 | close window |
  | Super | the Super key | open the menu |
  | Ctrl+W, Ctrl+T, Ctrl+N | that combination | close tab, new tab, new window |
  | Ctrl+Alt+T | Ctrl+Alt+T | open a terminal |
  | Ctrl+Alt+L | Ctrl+Alt+L | lock the screen |

  Ctrl+Alt+Backspace is deliberately not offered: on ChoppyMini it ends the desktop session.
- **Nothing stays pressed by accident.** Keys you hold are released on ChoppyMini when focus leaves the
  desktop, when the window loses focus, and when the connection ends.
- In Chromium, fullscreen also asks the browser to pass Alt+Tab, Super and Ctrl+W through to
  ChoppyMini (the Keyboard Lock feature). Firefox does not have it. This was not exercised in testing.

## Clipboard

Nothing is copied in either direction until you press a button in the Clipboard panel.

**To ChoppyMini**

1. Type or paste text into *Text to send*. *Paste from this computer* reads your clipboard into the box
   (the browser may ask first); if the browser refuses, paste into the box with Ctrl+V.
2. *Send to clipboard* puts it on ChoppyMini's clipboard. Paste there with Ctrl+V.
3. *Type as keystrokes* types the text into whatever has the keyboard on ChoppyMini. Use it where
   pasting is not possible (a lock screen, some terminals) and for characters the clipboard cannot carry.

**From ChoppyMini**

Text copied on ChoppyMini with Ctrl+C appears under *Last text copied on ChoppyMini*. *Copy to this
computer* puts it on your clipboard; if the browser refuses, the text is selected for Ctrl+C.

The clipboard through x11vnc carries Latin-1 text. Finnish letters pass. Characters outside it, such
as `€`, arrive as `?`, and the panel tells you how many were affected.

## View only

Settings → **View only** stops all mouse and keyboard input from this window. A *View only* badge
shows in the toolbar, and Special keys and clipboard sending are disabled.

## What the page tells you when something is wrong

| State | Meaning | What to do |
|---|---|---|
| Disconnected | Nothing is connected. | Connect. |
| Connecting | Checking the gateway, then opening the desktop. If ChoppyMini does not answer at first, it tries three more times over about 6 s, showing the attempt count, before reporting it. Opening the desktop gives up after 15 s. | Cancel if you change your mind. |
| Password required | ChoppyMini is reachable and wants the desktop password. | Enter it. A wrong password is reported once and never retried automatically. |
| Connected | Live. | |
| Reconnecting | A working connection dropped. Five attempts over about 30 s, with a countdown. | Wait, **Retry now**, or **Cancel**. |
| Can't reach ChoppyMini | No answer over Tailscale. | Check Tailscale on ChoppyPC: `tailscale status`. |
| The remote gateway is not running | ChoppyMini answered, the gateway did not. | `ssh choppymini systemctl --user restart choppyremote-gateway` |
| The remote-desktop service is not available | The gateway runs, x11vnc does not. Often: nobody is logged in to the desktop. | `ssh choppymini systemctl --user status choppyremote-vnc` |
| This device is not authorized | The Tailscale account or device is not on the allowlist. | [Allow it](operations.md#allow-another-device-or-account). |
| Too many connection attempts | The gateway's rate limit. | Wait a minute. |
| Too many wrong passwords | 5 wrong passwords from this device within 15 minutes. Locked for 15 minutes, twice as long each further time, up to 24 hours. | Wait, then Retry. A correct password clears the count. Restarting the gateway clears it at once. |
| ChoppyMini is open in other ChoppyRemote windows | Three viewers are connected already. | Close one. |

The table uses ChoppyMini's names; on ChoppyPC the page names ChoppyPC, and its commands use
`ssh choppypc-1` and its own services (`choppyremote-gateway`, `app-org.kde.krfb@choppyremote`).
Failure panels show the command to run, with a Copy button.

## Separate window

The launcher and its app window exist on ChoppyPC, for ChoppyMini. Elsewhere, *Open in separate
window* opens a browser pop-up, and if the browser blocks it, says so.

The cleanest separate window is the app window from the launcher. *Open in separate window* in a
browser tab gets you there in one of two ways:

- If the browser opens a real pop-up window, the connection moves to it without asking for the
  password again. A browser pop-up keeps a small address bar; the page cannot remove that.
- If the browser blocks the pop-up or turns it into a tab (Firefox does this when it is set to open
  new windows in tabs, which is how the Firefox on ChoppyPC is set), the page closes the stray tab and
  asks the desktop to start the app window. The browser may ask once whether this site may open
  ChoppyRemote. Enter the password in the app window; the tab you started from stays connected
  until you disconnect it or close it.

## Two windows

Opening the page in a second window of the same browser and connecting there makes the first window
let go, with a note. Two different browsers can be connected at once; both see and control the same
desktop.

## Limits

- **After a reboot** the desktop exists only once someone has logged in at the machine. Until then the
  page reports that the remote-desktop service is not available. Automatic login was deliberately not
  enabled. On ChoppyPC, KDE may also ask at the machine to allow screen sharing again.
- **A sleeping computer** cannot be woken from here; the chooser shows it as offline or asleep.
- **Too many wrong passwords** lock the device out for 15 minutes, then longer; see
  [What the page tells you](#what-the-page-tells-you-when-something-is-wrong).
- **A locked desktop** shows its lock screen. Unlock it with the account password.
- **Shared screen.** It is the real desktop on the real monitor.
- **Resolution** stays what the monitor uses; see Display modes.
- **Firefox shortcuts** such as Ctrl+W act on Firefox. Use Special keys or the Chromium app window.
- **No audio, no file transfer, no multi-monitor layout control.**
- **Keyboard layout.** On ChoppyMini the page assumes a Finnish layout when it has to choose a
  modifier for a symbol. ChoppyPC resolves symbols itself. See [Architecture](architecture.md#keyboard-mapping).
- **Clipboard.** ChoppyMini takes Latin-1 text only; ChoppyPC takes any text.
