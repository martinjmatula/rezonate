# Rezonance — MVP

*When one string plays, the one nearby sings too.*

A mobile web app for sharing music with the people around you. People **send their signal** as an anonymous **frequency** (for example "Lambda Wave"), and people nearby **tune in**. The server keeps every listener's Spotify **locked in** to the same song, so phones can stay in pockets.

The app runs on **Render's free plan**, so it doesn't need your computer. Testers open a link in Safari.

**What's in the folder**

| File | What it is | Upload to GitHub? |
|---|---|---|
| `server.js` | The server | Yes |
| `app.html` | The phone screens | Yes |
| `package.json` | Tells Render how to start the app | Yes |
| `README.md` | This guide | Yes |
| `.gitignore` | Keeps private files out of GitHub (hidden on Mac) | Optional |
| `settings.example.env` | Only for running on a computer | Optional; it holds no secrets |

> Never upload a `settings.env` or `data.json` file. They would hold your tester code and testers' Spotify logins.

---

## Deploy on Render (about 20 minutes, one time)

Use a personal computer if you can.

### 1. Put the code on GitHub

1. Create a free account at **github.com**.
2. Click **+ → New repository**. Name it `rezonance` and choose **Private**. Click **Create repository**.
3. On the next page, click **uploading an existing file**.
4. Drag in `server.js`, `app.html`, `package.json` and `README.md`, then click **Commit changes**.

### 2. Create the service on Render

1. Sign up at **render.com** using **Sign in with GitHub**.
2. Click **New → Web Service**, and connect your `rezonance` repository. If it isn't listed, choose to configure GitHub access and allow Render to see it.
3. Fill in:
   - **Name:** `rezonance`. This becomes part of your web address.
   - **Language:** Node
   - **Build Command:** `npm install`. The app has no dependencies, so this finishes instantly.
   - **Start Command:** `node server.js`
   - **Instance Type:** **Free**
4. Under **Environment Variables**, add:
   - `SPOTIFY_CLIENT_ID`: from your Spotify dashboard
   - `TESTER_CODE`: a short code you'll give testers
   - `SESSION_SECRET`: click **Generate** to fill in a random value. This keeps testers logged in when the free server sleeps or restarts. Don't change it later, or everyone has to log in again.
   - Optional: `NEARBY_METERS` (default `100`; use `50000` to test from different places), `BROADCAST_HOURS` (default `2`), `PAUSE_DROP_MINUTES` (default `5`)
5. Under **Advanced**:
   - **Health Check Path:** `/healthz`
6. Click **Create Web Service**. After a minute or two, the log shows **Rezonance is running**, and your address appears at the top of the page, like `https://rezonance-ab12.onrender.com`.

### How the free plan behaves

- **It sleeps when nobody's using it.** After 15 minutes with no signals on and nobody opening the app, Render puts it to sleep. The next person to open the link waits **about a minute** while it wakes up, and Render shows a loading page meanwhile.
- **It stays awake during sessions.** While any signal is on, the app pings itself every 10 minutes, so it doesn't fall asleep while phones are locked in pockets.
- **Logins survive.** Testers stay connected through sleep and restarts. Their login is kept in an encrypted cookie on their own phone.
- **Signals don't survive a restart.** If Render restarts the server (after an update, or occasionally on its own), active signals end. People just send their signal again.
- **Free hours:** Render gives each account 750 free hours a month, enough for one app running nonstop.

If interruptions start getting in the way of testing, switch the Instance Type to **Starter** (about $7/month) in the service's settings. Nothing else changes.

### 3. Point Spotify at your new address

In **developer.spotify.com/dashboard**, open your app and go to **Settings → Edit**:

- Under **Redirect URIs**, add your Render address followed by `/callback`, for example `https://rezonance-ab12.onrender.com/callback`. It must match exactly. The Render log prints the exact one it expects.
- Make sure **Web API** is ticked.
- Under **User Management**, add the Spotify email of every tester, up to 5 people including you.

### 4. Try it

Open your Render address on your phone, enter the tester code, and tap **Connect Spotify**.

---

## Updating the app later

On GitHub, open the repository, click **Add file → Upload files**, drag in the new version of a file, and commit. Render picks up the change and redeploys automatically in about a minute. The service is briefly unavailable while it restarts, and any active signals end. Logins stay.

## Checking what's happening

Open your service on Render and click **Logs**. It shows who sent a signal, locked in and tuned out, plus any Spotify errors.

---

## Inviting testers

Send each tester:

1. Your Render address
2. The tester code
3. These steps:
   - Open the link in **Safari**
   - Tap **Share → Add to Home Screen**, so it opens like an app
   - Enter the code, then tap **Connect Spotify**
   - Allow location when asked
   - Keep the **Spotify app** installed and signed in. That's where the music plays.

Tuning in needs Spotify Premium. Anyone can send a signal.

---

## How it works for testers

- **Send your signal:** you get an anonymous frequency name, like "Lambda Wave" or "Omega Wave." Play anything in Spotify, then lock your phone.
- **Frequencies around you:** lists frequencies within 100 m, with the current song and how many people are locked in.
- **Tune in:** your Spotify switches to the frequency's song at the same spot and stays **locked in** from then on.
- **Static:** if the frequency pauses or plays a podcast, listeners pause too. After 5 minutes of static, the connection drops.
- **Tune out:** tap Tune out, or pick your own song in Spotify.
- **Signal off:** signals fade after 2 hours, or when the sharer taps Signal off.
- **Colors** follow the album art of whatever is playing.

---

## Test plan

| # | Test | Pass if |
|---|------|---------|
| 1 | Sharer skips songs | Listener follows within about 5 seconds |
| 2 | Let several songs play | Listener stays in step; no noticeable gap |
| 3 | **Lock both phones for 15 minutes** | Listener keeps following |
| 4 | Sharer pauses, then resumes | Listener pauses and resumes |
| 5 | Sharer plays a podcast | Listener is paused, and the frequency shows "Static" |
| 6 | Listener picks their own song | They're tuned out with a message |
| 7 | Two listeners on one frequency | Both stay locked in |
| 8 | A real shared space (café, gym, dorm) on cell data | Same results as at home |
| 9 | Run for 45 minutes with 3 or more people | No "Spotify asked us to slow down" messages |

---

## Common problems

- **"Spotify refused this account"**: add that person's Spotify email under User Management in the Spotify dashboard.
- **"INVALID_CLIENT: Invalid redirect URI"**: the redirect URI in the Spotify dashboard doesn't exactly match your Render address + `/callback`.
- **"Open Spotify on this phone and play any song"**: Spotify forgets idle phones. Play something for a second and it locks in on the next check.
- **No frequencies showing:** both people must be within 100 m, and indoor GPS can be off by 50 m or more. Testing from different places? Set `NEARBY_METERS` to `50000` in Render's Environment tab.
- **Location blocked on iPhone:** go to Settings → Privacy & Security → Location Services → Safari Websites → While Using the App.
- **Deploy failed or the app won't start:** check Render's **Logs**. A message starting with "Can't start" names the missing setting.
- **The link takes a minute to load:** the free server was asleep. It wakes up on that first visit.
- **Everyone has to reconnect Spotify:** `SESSION_SECRET` is missing or was changed. Set it once and leave it.
- **A signal ended by itself:** Render restarted the server. Send it again.

---

## Optional: running on a computer

For quick experiments, use a personal machine. Copy `settings.example.env` to `settings.env`, fill it in, add `http://127.0.0.1:8888/callback` as a Spotify redirect URI, and run:

```
node --env-file=settings.env server.js
```

Then open `http://127.0.0.1:8888`. It's only reachable from that computer.
