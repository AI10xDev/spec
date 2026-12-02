"""Local-only fixture used by Playwright; all execution is a fake staged runner."""
import asyncio
import importlib.util
from pathlib import Path
import sys

source = Path(__file__).resolve().parents[1] / "backend/src/wss_test.py"
spec = importlib.util.spec_from_file_location("wss_test", source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

async def main():
    fixture = module.EndToEnd()
    await fixture.asyncSetUp()
    try:
        print(fixture.origin + "/#token=" + fixture.access, flush=True)
        await asyncio.to_thread(sys.stdin.readline)
    finally:
        await fixture.asyncTearDown()

asyncio.run(main())
