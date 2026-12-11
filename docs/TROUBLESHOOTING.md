# Troubleshooting

This page covers the problems you are most likely to hit while running Facenox from source.

## The desktop app opens but the backend never becomes ready

Check the Python environment first.

- Confirm that the virtual environment (`venv/` at the repository root or `server/venv/` inside the server directory) exists.
- Confirm that the virtual environment contains the packages from `server/requirements.txt`.
- If needed, recreate the environment at the repository root:

```bash
# Run from the repository root. Remove the old disposable environment first.
# Windows (Command Prompt)
rmdir /s /q venv
py -3.13 -m venv venv
venv\Scripts\activate

# macOS / Linux
rm -rf venv
python3.13 -m venv venv
source venv/bin/activate

# Install requirements
python -m pip install -r server/requirements.txt
```

Do not reuse a Python 3.15 virtual environment for this backend: ONNX Runtime does not yet publish CPython 3.15 wheels.

If you also need formatting/linting tools or backend packaging tools, run:

```bash
pip install -r server/requirements-dev.txt
pip install -r server/requirements-build.txt
```

The Electron app's process manager dynamically searches for a Python interpreter in both the repository root (`venv/`) and the backend directory (`server/venv/`) before falling back to the system Python.

## Port `7400` is already in use

Facenox's local backend uses port `7400` by default. Another Facenox instance or an orphaned Python process can block startup. Identify the process first. Close it normally if it belongs to Facenox; do not terminate an unrelated service.

### Windows

```bash
netstat -ano | findstr :7400
taskkill /PID <PID>
```

### macOS or Linux

```bash
lsof -i :7400
kill <PID>
```

## Windows SmartScreen or Smart App Control (SAC) blocks execution

Verify that the installer came from the official Facenox release page and check its signing notes. On a managed computer, ask the administrator to review the warning and installation policy. See [Code Signing Policy](CODE_SIGNING_POLICY.md).

## `ImportError` or DLL errors on Windows

This usually means a missing runtime dependency or a broken Python environment.

Try the following:

1. Recreate the virtual environment.
2. Reinstall backend runtime dependencies from `server/requirements.txt`.
3. Install the current Microsoft Visual C++ Redistributable if the error points to missing DLL support.

Official Microsoft download page:
https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist

## `ImportError: libgthread-2.0.so.0` on Linux

Older Facenox builds and development environments that still have the full `opencv-python` wheel can hit this error if the GLib thread runtime is missing. For development, recreate the virtual environment and install the current `server/requirements.txt` to use the headless wheel.

Install the system package that provides `libgthread-2.0.so.0`, then restart the app.

Examples:

```bash
# openSUSE Tumbleweed
sudo zypper install libgthread-2_0-0

# Debian / Ubuntu
sudo apt install libglib2.0-0

# Fedora
sudo dnf install glib2
```

After installing the package, verify the backend dependency directly:

```bash
# Activate the root virtual environment
source venv/bin/activate

# Verify opencv imports successfully
python -c "import cv2; print(cv2.__version__)"
```

## Camera access fails

Check these basics first:

- another app is not already holding the camera
- OS camera permissions allow Facenox to use the device
- the selected camera in Facenox still exists

If the wrong device is selected, switch cameras in the desktop settings and retry.

## Camera preview is green or looks like static on Linux

If the preview is bright green, striped, or looks like random sensor noise, the camera is usually opening with the wrong pixel format rather than failing completely.

This is common on Linux laptops that expose several `/dev/video*` nodes for one physical webcam. Some nodes are:

- the normal RGB camera feed
- IR or depth-related feeds
- metadata or motion-raw nodes that should not be used as a normal webcam

Facenox currently relies on Electron/Chromium camera selection, so it can only show the logical camera devices that the browser stack exposes. That is why you may only see one or two options in the app even when Linux shows more `/dev/video*` entries.

### openSUSE Tumbleweed checks

Install the basic V4L inspection tools:

```bash
sudo zypper install v4l-utils ffmpeg
```

List the camera groups and their backing device nodes:

```bash
v4l2-ctl --list-devices
```

Then inspect the formats for each candidate node:

```bash
v4l2-ctl -d /dev/video0 --list-formats-ext
v4l2-ctl -d /dev/video1 --list-formats-ext
```

What to look for:

- `MJPG` or `YUYV` usually means a normal webcam format
- `GREY`, `BA81`, `GBRG`, `RGGB`, or similar Bayer/raw formats often produce green or noisy output in apps that expect a regular color stream

Try the same node in a native viewer to see whether the issue is system-wide or Electron-specific:

```bash
ffplay -f v4l2 -input_format mjpeg /dev/video0
ffplay -f v4l2 -input_format yuyv422 /dev/video0
```

Interpret the result like this:

- If `ffplay`, Cheese, or another native camera app also shows green output, the problem is in the Linux camera stack or driver negotiation.
- If native apps look correct but Facenox stays green, Electron/Chromium is likely picking a bad format for that device.

### Practical workarounds

- Switch to the other camera option in Facenox if one entry is the RGB node and the other is an IR/raw node.
- Test the camera in another Linux app first to identify which device node is the usable one.
- On rolling distros like Tumbleweed, try a newer or older kernel if the issue started after an update.
- If your laptop uses Intel IPU/MIPI hardware, check whether the system is routing the camera through `libcamera` or exposing incomplete V4L compatibility nodes.

When reporting this issue, include:

- distro and version, for example `openSUSE Tumbleweed`
- desktop session, for example Wayland or X11
- output of `v4l2-ctl --list-devices`
- output of `v4l2-ctl -d /dev/videoX --list-formats-ext` for the affected node
- whether native apps also show the same green preview

## Recognition works slowly

Facenox is designed exclusively for CPU execution. It runs local ONNX Runtime inference using optimized CPU vector instructions (such as AVX2 on x86 or NEON on ARM). It does not compile, distribute, or support GPU runtimes (like CUDA) to avoid requiring a dedicated GPU.

If performance is lower than expected:

- Ensure your CPU supports AVX2 (x86_64) or NEON (ARM/Apple Silicon) instructions.
- Close other camera-heavy or high-CPU applications.
- Reduce your active attendance group size for testing.

## Facenox Cloud pairing fails

Common causes:

- wrong Cloud server address
- expired or already-claimed pairing code
- Cloud deployment missing required environment variables
- the device cannot reach the Facenox Cloud server

What to verify:

- the Cloud server address is correct and includes the protocol, for example `https://facenox.com`
- the pairing code is still valid
- the Facenox Cloud server can respond to `POST /api/device/pair`

## Cloud sync fails

Cloud connectivity is not required for local attendance. If local recording also stops, check the camera and local service.

For sync issues, check:

- the device is still paired
- the stored device token has not been revoked
- the Cloud deployment is reachable
- the last sync message in Settings > Cloud sync

The sync model is snapshot and event-based. A failed Cloud push does not mean local attendance data was lost.

## Initial sync never appears in the Facenox Cloud Overview

After pairing, the desktop attempts an immediate first sync. If that does not appear in the Facenox Cloud Overview:

- confirm that pairing succeeded fully
- check the last sync message in the desktop app
- inspect the Facenox Cloud server deployment logs for `/api/sync/push`
- retry with the manual **Sync now** button

## Need deeper inspection?

When the problem is not obvious, gather:

- operating system and version
- whether you are running from source or from a packaged build
- whether the issue is desktop-only or Facenox Cloud sync related
- the exact error message shown by the app

Then open an issue with reproduction steps or a security advisory if the report is security-sensitive.
