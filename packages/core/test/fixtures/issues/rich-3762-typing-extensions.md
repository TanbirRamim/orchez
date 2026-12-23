Please resolve this GitHub issue in this repository.

# [REQUEST] Remove `typing_extensions` as a run time dependency

**How would you improve Rich?**

Rich currently has run time a dependency on typing_extensions, but this can be removed by moving all the imports into type checking blocks,

e.g.

```python
if sys.version_info >= (3, 11):
    from typing import Self
else:
    from typing_extensions import Self  # pragma: no cover
```

Becomes:

```python
from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
        # Can be replaced with `from typing import Self` in Python 3.11+
        from typing_extensions import Self 
```

Or you can avoid `from __future__ import annotations` and when type hinting use `"Self"` instead of `Self`.

And then you move `typing-extensions` from `tool.poetry.dependencies` to `tool.poetry.dev-dependencies` in `pyproject.toml`.

**What problem does it solve for you?**

This reduces the amount of dependencies rich has, which helps with dependency conflicts and reduces the amount of IO that happens for the many consumers of rich.

But as a pip maintainer this is a slightly bigger issue for us, as we vendor rich, and it will allow us to stop vendoring `typing-extensions` which reduces the size of our distribution, and prevents edge cases with `typing-extensions` (which one popped up recently: https://github.com/pypa/pip/issues/13428).

I am happy to raise a PR to complete this work.

