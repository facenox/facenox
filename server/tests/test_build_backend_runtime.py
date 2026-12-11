import unittest

from build_backend import python_runtime_error


class PythonRuntimeCompatibilityTests(unittest.TestCase):
    def test_rejects_python_315_without_onnx_runtime_wheel(self):
        error = python_runtime_error((3, 15, 2), "Linux", "x86_64")
        self.assertIn("no CPython 3.15 wheel", error)

    def test_rejects_python_before_numpy_minimum(self):
        error = python_runtime_error((3, 11, 9), "Linux", "x86_64")
        self.assertIn("require Python 3.12 or newer", error)

    def test_allows_python_314_on_linux(self):
        self.assertIsNone(python_runtime_error((3, 14, 0), "Linux", "x86_64"))

    def test_rejects_python_314_on_intel_macos(self):
        error = python_runtime_error((3, 14, 0), "Darwin", "x86_64")
        self.assertIn("Intel macOS", error)

    def test_allows_python_313_on_intel_macos(self):
        self.assertIsNone(python_runtime_error((3, 13, 0), "Darwin", "x86_64"))


if __name__ == "__main__":
    unittest.main()
