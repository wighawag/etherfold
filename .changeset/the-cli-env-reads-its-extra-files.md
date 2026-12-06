---
'etherfold': minor
---

The `etherfold` CLI loads its `.env` files with ldenv 0.10 (was 0.5), so a `.env` can name more files in `LDENV_EXTRA_FILES` (a dev stack's ports file, say) and a `${PORT_X}` reference from one of them expands to its value instead of an empty string. An env file written for ldenv 0.5 can read differently: `ENV_ROOT_FOLDER` is replaced by `LDENV_OVERRIDE_FOLDER` or `LDENV_BASE_FOLDER`, `.root.env` and `MODE_ENV` are no longer read, `ENV_EXTRA_FILES` in a file is refused, `${X}` resolves to X's final value whichever file sets it, a reference cycle is an error, and a value from the process environment is no longer expanded. An env file ldenv refuses stops the CLI with `etherfold: <reason>`, the reason naming the file, exit 1. The process env still wins over every file.
