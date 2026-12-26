# Connect your tests to the mind-map

The check compares two versions by reading them. That says nothing about code that no longer does
anything, and nothing was run. With your own tests it can say more:

```
npm run check -- <repo> <base> <head> --tests "<command>" --test-files tests,pytest.ini
```

- The tests of the **new** version run on both versions, in temporary copies. A test that passes on
  the old code and fails on the new code is shown first.
- Each test is connected to the parts of the map it really executes. The report names the tests for
  every changed part, and the changed parts that no test runs. The map file keeps the connection.

Without `--tests` the check works as before. In both cases, removed code that nothing used is listed
with its history: never used, or used until a certain commit.

## The command

It runs in the root of the copy and writes standard files into the folder `$AUTOTESTER_OUT`:

| File | Content |
| --- | --- |
| `coverage.lcov` | LCOV with the name of the test in `TN:` before each block, or |
| `coverage.json` | the JSON report of coverage.py with contexts |
| `junit.xml` | the result of each test (optional) |

Files that git does not track, such as `node_modules` or a virtual environment, are not in the copy.
Use absolute paths to them or install them in the command. Only run this on code you trust: the
command executes code of both versions.

Python with pytest and pytest-cov:

```sh
python -m pytest --cov=. --cov-context=test --cov-report= --junitxml="$AUTOTESTER_OUT/junit.xml"
python -m coverage json -q --show-contexts -o "$AUTOTESTER_OUT/coverage.json"
```
