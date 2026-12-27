# Sangam — Independent Frontend Development Guide (Windows)

Run the complete Project Sangam website locally on Windows with **zero production credentials**, **zero Firebase/Google Cloud login**, **zero Vercel access**, and **zero manual `.env` files**.

Everything runs offline on loopback (`127.0.0.1`) against a dedicated isolated demo project (`demo-sangam-local`) using synthetic academic data and an offline Mock Google Drive adapter.

---

## 1. Required Software

Install these once on your Windows machine:

| Software | Minimum Version | Notes |
|---|---|---|
| **Git** | Any recent version | To clone the repo and open Pull Requests |
| **Node.js** | **22 or newer** (tested on 24.x; matches pinned `firebase-tools@16.0.1`) | Includes `npm` |
| **Java (JDK)** | **25 or newer** (recommended: **Temurin OpenJDK 25 LTS**) | Required by pinned `firebase-tools@16.0.1` for the local Cloud Firestore Emulator |

> You do **NOT** need to install `firebase-tools` globally, log in to Firebase, install `gcloud`, or create any `.env` / `.env.local` file.

Verify installation in PowerShell:

```powershell
node --version
java -version
git --version
```

---

## 2. First-Time Setup

```powershell
git clone https://github.com/utshaNandi/Sangam.git
cd Sangam
npm ci
```

### First-run downloads (one time only)
The very first time you run `npm run dev:frontend`, the pinned `firebase-tools` CLI will download the Firebase Auth/Firestore Emulator JAR and Emulator UI binaries to your local user cache. After that first download completes, all runtime app features work offline without internet access.

---

## 3. Starting the Frontend Demo Environment

Run one command from the repository root:

```powershell
npm run dev:frontend
```

This single command automatically:
1. Checks Node.js, Java, and installed dependencies.
2. Checks that all 5 dedicated loopback ports are free (without stopping unrelated apps).
3. Starts the Firebase Auth & Firestore Emulators for `demo-sangam-local`.
4. Loads any previously saved local changes (or seeds fresh synthetic data idempotently).
5. Starts the isolated Express demo backend (`127.0.0.1:3002`) and verifies its demo identity.
6. Starts the Vite frontend dev server with Hot Module Replacement (`127.0.0.1:5174`).

### Local Service URLs

| Service | URL |
|---|---|
| **Sangam Frontend (Vite + HMR)** | `http://127.0.0.1:5174` |
| **Demo Express Backend API** | `http://127.0.0.1:3002` |
| **Firebase Emulator UI** | `http://127.0.0.1:4000` |
| **Firebase Auth Emulator** | `http://127.0.0.1:9099` |
| **Cloud Firestore Emulator** | `http://127.0.0.1:8080` |

> These ports are completely separate from the backend developer's normal environment (`5173` / `3001`) **and** from the automated emulator test suite (`demo-sangam-test` on `19099` / `18080`, `firebase.test.json`).

### Interactive Demo vs Automated Test Emulators

| Environment | Command | Project ID | Auth / Firestore Ports | Persistence |
|---|---|---|---|---|
| **Interactive Frontend Demo** | `npm run dev:frontend` | `demo-sangam-local` | `127.0.0.1:9099` / `127.0.0.1:8080` (UI: `4000`) | Persisted in `.emulator-data/` |
| **Automated Regression Tests** | `npm run test:emulators` | `demo-sangam-test` | `127.0.0.1:19099` / `127.0.0.1:18080` (UI disabled) | Disposable in-memory only |

Both environments can run simultaneously. Automated test helpers (`tests/helpers/emulatorTestSafety.mjs`) fail closed and refuse to target `demo-sangam-local`, `9099`/`8080`, `.emulator-data/`, production (`sangam-30ac8`), or real credentials.

---

## 4. Demo Login Accounts (Emulator-Only)

- **Shared password for all demo accounts:** `DemoLocal#2026!`
- **Synthetic institution:** `DEMO_INST`

| Role | Email | What to Test |
|---|---|---|
| **Director** | `director@sangam-demo.example.edu` | Approvals, subjects, allocations, timetables, announcements, full institutional view |
| **Faculty (Mock Drive ON)** | `ananya.demo@sangam-demo.example.edu` | CS 2nd Yr Sec A & B, attendance, assignments, submissions, study materials, connected Mock Drive |
| **Faculty (Mock Drive OFF)** | `rohit.demo@sangam-demo.example.edu` | CS 3rd Yr Sec A, disconnected Drive state + offline connect/disconnect flow |
| **Faculty (No Allocations)** | `meera.demo@sangam-demo.example.edu` | ECE empty/unallocated faculty state |
| **Student (CS 2Y Sec A)** | `student01@sangam-demo.example.edu` (also `student02`..`04`) | Attendance, timetable, announcements, upcoming & past assignments, submissions, study materials |
| **Student (CS 2Y Sec B)** | `student05@sangam-demo.example.edu` (also `student06`..`08`) | Section isolation vs Sec A |
| **Student (CS 3Y Sec A)** | `student09@sangam-demo.example.edu` (also `student10`..`12`) | 3rd Year Operating Systems view |
| **Pending Student** | `pending.student@sangam-demo.example.edu` | Pending approval restriction screen |
| **Pending Faculty** | `pending.faculty@sangam-demo.example.edu` | Unapproved faculty restriction screen |

These accounts exist **only** inside the local emulator on `127.0.0.1:9099` and cannot be used on the live website.

---

## 5. Daily Development Workflow

1. Open PowerShell in the project folder and run `npm run dev:frontend`.
2. Open `http://127.0.0.1:5174` in your browser.
3. Edit React/CSS files in `src/` — **Vite Hot Module Replacement (HMR)** updates the page immediately without refreshing or pushing to GitHub.
4. Inspect live dummy documents or Auth users anytime at `http://127.0.0.1:4000`.
5. When done, press **`Ctrl+C`** in the terminal to cleanly export your local demo data and shut down all 5 services.

### What works offline vs simulated
- **Real app code:** Firebase Auth Emulator, Firestore Emulator + real `firestore.rules`, Express API routes, role-based access control, announcements, attendance, timetables, subjects, assignments, submissions, study materials.
- **Simulated locally (never leaves your PC):** Google Drive connect/disconnect, folder creation, PDF uploads/downloads/listing/deletion (stored in `.emulator-data/mock-drive/`).
- **Intentionally disabled:** External AI similarity checking returns an honest unavailable state (`503 AI_DEMO_DISABLED`). Zero fabricated similarity percentages are generated.

---

## 6. Resetting Dummy Data

To restore the original clean synthetic dataset (whether demo servers are running or stopped):

```powershell
npm run dev:reset
```

This deletes **only** the local `demo-sangam-local` Auth/Firestore data, `.emulator-data/mock-drive/`, and any stale `.emulator-data/firebase-export/` snapshot, then restores the default dataset. It never touches production, `.env.local`, or unrelated projects.

---

## 7. Shutdown and Restart

- Press **`Ctrl+C`** in the `npm run dev:frontend` terminal.
- Wait until you see `[dev:frontend] All spawned demo services stopped.`
- Your edits inside the emulators are exported to `.emulator-data/firebase-export/` (gitignored) and automatically imported the next time you run `npm run dev:frontend`.

---

## 8. Troubleshooting

| Issue | Fix |
|---|---|
| `java was not found in PATH` | Install Temurin OpenJDK 25 LTS (required by pinned `firebase-tools@16.0.1`), close PowerShell, open a new PowerShell, and re-run `npm run dev:frontend`. |
| `required loopback ports are already in use` | Another terminal or app is using `9099`, `8080`, `4000`, `3002`, or `5174`. Close that app (the launcher never kills unrelated processes) and retry. |
| `DEMO_BACKEND_NOT_VERIFIED` (`503`) | Wait for the backend banner to show `READY`, or restart `npm run dev:frontend`. Demo mode refuses to proxy to non-demo backends. |
| `Missing local firebase-tools dependency` | Run `npm ci` from the repository root. |
| Odd or messy dummy data after testing | Run `npm run dev:reset`. |
| First startup takes longer | Normal — emulator binaries are downloading once to your local cache. |

---

## 9. Git Collaboration Workflow

Never push directly to `main`.

```powershell
# 1. Start from the latest main
git checkout main
git pull origin main

# 2. Create a focused frontend branch
git checkout -b feat/your-ui-change

# 3. Make changes and test locally at http://127.0.0.1:5174
npm run build

# 4. Commit and push your branch
git add <your-changed-files>
git commit -m "feat(ui): describe your change"
git push -u origin feat/your-ui-change
```

Then open a **Pull Request** targeting `main` on GitHub so both frontend and backend changes can be reviewed before merging and deploying.

### Never commit secrets
Always leave `.env`, `.env.local`, private keys, credentials, tokens, `.emulator-data/`, and real student/faculty information out of Git. The repository is **public**.
