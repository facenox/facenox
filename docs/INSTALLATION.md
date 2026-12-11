# Installation

This guide covers local development and desktop builds for the open source Facenox repository.

Installing a packaged release for your team? Start with [Set up Facenox Desktop](GETTING_STARTED.md). You do not need the developer tools below for a packaged installation.

## Prerequisites

- Windows, macOS, or Linux
- Node.js 22.12 or newer (Node.js 24 LTS recommended)
- Python 3.12–3.14 (Python 3.13 recommended; Python 3.15 is not currently supported because ONNX Runtime has no CPython 3.15 wheel yet)
- `pnpm` 12.29.0 (the repository pins this through `packageManager`)

On macOS Intel, use Python 3.12 or 3.13: the newest ONNX Runtime release with an Intel macOS wheel is 1.23.2.
- A webcam for live recognition testing

Recommended for development:

- 8 GB RAM or more
- A recent x86-64 CPU with AVX2 support

## Repository Layout

- `app/`: Electron desktop app
- `server/`: local Python backend
- `docs/`: project documentation

## Local Development Setup

### 1. Clone the repository

```bash
git clone https://github.com/facenox/facenox.git
cd facenox
```

### 2. Create the Python environment

The desktop app looks for a Python interpreter in the virtual environment. By default, it is recommended to create it at the project root (`venv/`):

```bash
# Windows
py -3.13 -m venv venv

# macOS / Linux
python3.13 -m venv venv
```

> [!TIP]
> **Dual-Venv Auto-Detection**: For maximum developer flexibility, the application's process manager (`BackendProcessManager`) dynamically detects virtual environments located in **either** the project root (`/venv`) or the server subdirectory (`/server/venv`). Root-level `venv/` remains the recommended standard as it integrates natively with root shell tooling (like `dev-start.sh`).

Activate it:

```bash
# Windows
venv\Scripts\activate

# macOS / Linux
source venv/bin/activate
```

Install backend dependencies:

```bash
pip install -r server/requirements.txt
```

If your existing virtual environment has `opencv-python`, recreate it before installing these requirements. Both OpenCV wheels use the `cv2` namespace.

Optional dependency sets (run inside `server/` or point to it):

```bash
# Formatter and linter
pip install -r server/requirements-dev.txt

# PyInstaller packaging/build dependencies
pip install -r server/requirements-build.txt
```

### 3. Install desktop dependencies

Since this is a `pnpm` workspace, you must install all project dependencies directly from the repository root:

```bash
pnpm install
```

> [!NOTE]
> **Workspace-Aware Installation**: Since this project uses a `pnpm` workspace, running `pnpm install` in any subfolder (like `app/`) will automatically traverse up to the root, resolve all workspace projects, and maintain the single root `pnpm-lock.yaml`. However, running it directly from the repository root is recommended as a best practice to maintain a consistent developer workflow.

### 4. Start the desktop app

From the repository root, you can start the development workspace using either of these methods:

**Method A: Complete Workspace (starts backend and frontend automatically)**
```bash
./dev-start.sh
```

**Method B: Start Electron Frontend only (Electron will automatically spawn the backend in the background)**
```bash
pnpm dev
```

> [!NOTE]
> You can also run the development commands from any subdirectory inside the workspace. For example, if you are inside the `server/` directory, you can run the dev environment using the pnpm filter flag:
> ```bash
> pnpm --filter facenox dev
> ```

## Build Commands

You can compile and package the entire application directly from the repository root:

```bash
# Build both frontend and backend executable
pnpm build

# Package the application for specific targets
pnpm dist:win
pnpm dist:mac
pnpm dist:linux
```

Desktop build output is written under `app/dist/` and related build folders.

To package just the Python backend, run the build script. It creates a temporary virtual environment and installs the dependencies from `requirements-build.txt`.

```bash
cd server
python build_backend.py --test
```

## Troubleshooting

See [docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md) if the backend fails to start, the camera is unavailable, or Facenox Cloud pairing and sync fail.
