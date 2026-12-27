<h1 align="center">Sangam</h1>
<p align="center"><strong>Academic management for students, faculty and directors</strong></p>
<p align="center">
  <a href="https://esangam.vercel.app/"><strong>Open Sangam</strong></a> ·
  <a href="#local-demo">Run locally</a> ·
  <a href="FRONTEND_DEVELOPMENT.md">Developer guide</a> ·
  <a href="docs/SECRET_PREVENTION.md">Security guide</a>
</p>

Sangam brings a class timetable, attendance records, assignments and study materials into one place. Faculty can publish an assignment for a particular class, students can submit their work, and faculty can review submissions from the same dashboard.

## Development team

| Developer | Role | Focus |
| --- | --- | --- |
| [Ayan Agarwal](https://github.com/developer14-git) | Backend developer | Express APIs, Firebase authentication, Firestore access rules, Google Drive integration and local development tools |
| [Utsha Nandi](https://github.com/utshaNandi) | Frontend developer | React dashboards, interface design, responsive layouts and user interactions |

## What each role can do

| Role | Common tasks |
| --- | --- |
| **Student** | Check attendance and timetables, read announcements, download study materials and submit assignments. |
| **Faculty** | View assigned classes, record attendance, share materials, publish assignments and review submissions. |
| **Director** | Review pending approvals, manage faculty allocations and timetables, and publish announcements. |

## Local demo

Explore the dashboards with synthetic accounts and sample academic records. The demo uses local Firebase emulators and simulated Google Drive storage. No production credentials, cloud sign-in or `.env` file is needed.

**Recommended setup** · Git, Node.js 24 with npm (minimum Node.js 22+ per pinned `firebase-tools@16.0.1`), and **JDK 25+** (required by `firebase-tools@16.0.1` for the local Firebase emulators). Connect to the internet for the initial package and emulator downloads.

```sh
git clone https://github.com/utshaNandi/Sangam.git
cd Sangam
npm ci
npm run dev:frontend
```

Open [Sangam on your computer](http://127.0.0.1:5174) once startup finishes. Keep the terminal open while you work. Vite refreshes the interface as you save changes.

### Try a workflow

1. Sign in as faculty with `ananya.demo@sangam-demo.example.edu` and open **Study Materials**.
2. Sign out and sign in as a student with `student01@sangam-demo.example.edu`. Check which published materials the student can see.
3. Sign in as the director with `director@sangam-demo.example.edu` to explore faculty allocations and timetables.

Use the shared demo password `DemoLocal#2026!` only on the local demo. The [frontend development guide](FRONTEND_DEVELOPMENT.md) lists additional accounts, including pending users and faculty without a connected drive.

| Command | Purpose |
| --- | --- |
| `npm run dev:frontend` | Start the local demo again. |
| `Ctrl+C` | Stop the launcher. Wait for the export to finish before closing the terminal. |
| `npm run dev:reset` | **Discard local demo changes** and return to the sample dataset. |
| `npm run test:emulators` | Run all automated emulator regression suites on an isolated disposable test environment (`demo-sangam-test`, ports `19099` / `18080`). Safe to run while `dev:frontend` is active. |
| `npm run test:emulator-safety` | Run negative safety tests verifying automated tests refuse interactive demo and production targets. |

## How Sangam works

![React](https://img.shields.io/badge/React-20232A?logo=react) ![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white) ![Node.js](https://img.shields.io/badge/Node.js-286B38?logo=nodedotjs&logoColor=white) ![Express](https://img.shields.io/badge/Express-222222?logo=express) ![Firebase](https://img.shields.io/badge/Firebase-933400?logo=firebase&logoColor=white)

- **Frontend** — React and Vite power the role-specific dashboards. Firebase Authentication handles sign-in.
- **Data access** — Firestore rules govern direct browser access to records such as attendance and timetables. The Express API checks identity and permissions for server-managed operations.
- **Files** — The production backend integrates with Google Drive. The demo stores sample files locally and simulates connecting a drive.

## Security & Secret Prevention

Automated secret prevention is enforced locally via pre-commit hooks and remotely via GitHub Actions.

- **Pre-commit hook:** Runs automatically on `git commit` via Git's `core.hooksPath` set to `.githooks`. Configured automatically on `npm install`.
- **Run audit manually:** `npm run audit:secrets`
- **Run scanner self-tests:** `npm run audit:secrets:test`
- **Documentation:** See [docs/SECRET_PREVENTION.md](docs/SECRET_PREVENTION.md) for full details on secret prevention, protected credentials, and incident response.

## Contributing

Create a feature branch from the latest `main`. Test with synthetic data, review the files staged for commit and run the secret audit. Open a pull request describing the change and how you tested it. Keep credentials, emulator exports and real academic records out of Git.
