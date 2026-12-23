# Guide check record

Batch base 3e3542888d11c434ed436acba79942aac37efae7 matched the board.
GitHub reported main at 3fd6badd8508c5532fce4f53a2affab834890eda.
The managed checkout had read-only Git metadata. The branch attempt failed
and the approval request failed before execution. A separate local clone
in scratch allowed branch creation. No push, PR or hosted CI run.

The first npm launcher could not find npm-prefix.js. The attempted npm
symlink already existed. The next command linked the CLI beside the pinned
Node executable. Version checks then reported Node 24.21.0 and npm 11.19.0.
npm warned about unknown environment options. Installation and build passed.

The six README calls produced the recorded objects and statuses 0 through 5.
The targeted suite passed 3/3. The full check passed 261/261 across seven
files with zero skips. Peak RSS for 1, 16 and 128 MiB was 77.51, 84.68
and 95.74 MiB respectively. Truncating by one byte gave partial at 94.24 MiB.

## Shell transcript

Each entry gives the shell invocation's final status. Compound inspection
commands could finish successfully despite the intermediate errors above.
The npm launcher failure also left dist missing for the first help call.
Source files were written with patch operations. The final clean-clone
command's status and output are recorded separately in the batch result.

```text
[0] curl -fsSL 'https://api.imd.fun/goals/b86b500b-1b39-44d0-977f-11d7a53c119d/board?batch=tessera-verifier-v2' | head -c 3000
[0] git status -sb; git log -3 --oneline; node -v; npm -v; ls; cat package.json scripts/check.mjs; ls test schemas; curl -fsSL https://api.github.com/repos/khaed1/Tessera | grep default_branch; curl -fsSL https://api.github.com/repos/khaed1/Tessera/commits?per_page=2 | grep -m2 '^    "sha"'
[0] git switch -c guide-v2; mkdir -p test/scratch docs/verifier; curl -fsSL https://codeload.github.com/khaed1/Tessera/tar.gz/3fd6badd8508c5532fce4f53a2affab834890eda | tar xz -C test/scratch --strip-components=3 --wildcards '*/docs/architecture/*'; ls -R test/scratch | head -70; cat azure-pipelines.yml; grep -h '^test(' test/*.mjs
[0] cd test/scratch && for p in node-linux-x64-24.21.0 npm-11.19.0; do name=${p%-*}; mkdir "$name"; curl -fsSL "https://registry.npmjs.org/$name/-/$p.tgz" | tar xz -C "$name" --strip-components=1; done; ln -s npm-cli.js npm/bin/npm; grep -inE '^#.*(artifact|fingerprint|verif|reason|scope)|sha-?256|unverifiable|partial' canonical*; grep -iE '^#.*verif|unverifiable' requirements*
[0] export PATH=$PWD/test/scratch/node-linux-x64/bin:$PWD/test/scratch/npm/bin:$PATH TESSERA_STRICT_RUNTIME=1 npm_config_cache=$PWD/test/scratch/cache; node -v; npm -v; npm run install:offline && npm run build; node dist/cli/verify.js --help; ls fixtures/files; cat schemas/art*; head -100 schemas/ver*; grep -nE 'RSS|rss|assert' test/streaming*
[0] ln -s ../../npm/bin/npm-cli.js test/scratch/node-linux-x64/bin/npm; export PATH=$PWD/test/scratch/node-linux-x64/bin:$PWD/test/scratch/npm/bin:$PATH TESSERA_STRICT_RUNTIME=1 npm_config_cache=$PWD/test/scratch/cache; npm -v && npm run install:offline && npm run build && node dist/cli/verify.js --help; head -24 schemas/ver*; grep -nE 'export|EXIT' src/contracts/index.ts; cd test/scratch; sed -n '124,140p;189,231p;1777,1806p' canonical*; grep -E '^#.*(5\.|^|[Oo]utcome|[Ii]nterface)|algorithm' canonical* | head -32; grep -iE '^#.*(identity|integrity)|sha-?256' architecture*
[0] export PATH=$PWD/test/scratch/node-linux-x64/bin:$PWD/test/scratch/npm/bin:$PATH TESSERA_STRICT_RUNTIME=1 npm_config_cache=$PWD/test/scratch/cache; for f in sample modified truncated; do node dist/cli/verify.js --reference fixtures/files/sample.reference.json --file fixtures/files/$f.bin --json; echo $?; done; sed -n '24,31p' schemas/ver*; sed -n '128,143p;201,225p;249,263p' test/scratch/canonical*; grep -A11 '### 16.2' test/scratch/architecture*; grep -E 'IDV-00[12]|artifact identity' test/scratch/requirements* | head; grep -nE 'chunk|digest|stream' src/verify/index.ts; grep -nE 'test\(|AC-' test/acceptance* | head -30
[0] git clone --no-local . test/scratch/clean && git -C test/scratch/clean switch -c guide-v2; grep -A8 '### 16.2' test/scratch/architecture*; grep -E 'IDV-00[12]|[Ff]ingerprint' test/scratch/requirements* | head -5; grep -E 'Fingerprint Assertion|^## [78]\.' test/scratch/canonical* | head; grep -n 'DEFAULT_CHUNK' src/verify/*; sed -n '185,245p' src/cli/verify.ts; grep -n 'guard\|execArgv' test/acceptance* | head
[0] tail -75 src/cli/verify.ts; sed -n '26,32p' test/acceptance*; grep -A7 '### 5.6' test/scratch/canonical*; grep -A4 '### 12.5' test/scratch/canonical*; git status --short | head
[0] node dist/cli/verify.js --reference fixtures/files/sample.reference.json --file fixtures/files/sample.bin --json 2>/dev/null
[1] node dist/cli/verify.js --reference fixtures/files/sample.reference.json --file fixtures/files/modified.bin --json 2>/dev/null
[2] node dist/cli/verify.js --reference fixtures/files/sample.reference.json --file fixtures/files/truncated.bin --json 2>/dev/null
[3] node dist/cli/verify.js --reference fixtures/files/unsupported-algorithm.reference.json --file fixtures/files/sample.bin --json 2>/dev/null
[4] node dist/cli/verify.js --reference fixtures/files/scope-mismatch.reference.json --file fixtures/files/sample.bin --json 2>/dev/null
[5] node dist/cli/verify.js --reference fixtures/files/sample.reference.json --file fixtures/files/absent.bin --json 2>/dev/null
[0] grep -h '^test(' test/{toolchain,verifier,contracts,streaming}.test.mjs
[0] sed -n '31,40p' schemas/ver*; grep -A8 '^### 6.3' test/scratch/requirements*; grep -A8 '^### 5.6' test/scratch/canonical*
[0] export PATH=$PWD/test/scratch/node-linux-x64/bin:$PWD/test/scratch/npm/bin:$PATH TESSERA_STRICT_RUNTIME=1 npm_config_cache=$PWD/test/scratch/cache; npm run check -- test/docs.test.mjs
[0] export PATH=$PWD/test/scratch/node-linux-x64/bin:$PWD/test/scratch/npm/bin:$PATH TESSERA_STRICT_RUNTIME=1 npm_config_cache=$PWD/test/scratch/cache; npm run check
[0] git status --short | head; grep -E '^#.*(5.12|18\.|5.8)' test/scratch/canonical*; cat .gitignore; grep -n 'MiB.*match' .npm-check-cache/test-results.tap | tail -6
[0] wc -l .npm-check-cache/test-results.tap; tail -10 .npm-check-cache/test-results.tap; git -C test/scratch/clean status -sb; git -C test/scratch/clean log -1 --oneline
[0] tail -8 .npm-check-cache/test-results.tap; grep -nE 'timeout|spawnSync' test/acceptance.test.mjs; git diff --stat
[0] grep -A5 'peak RSS (MiB)' .npm-check-cache/test-results.tap; git status -sb
[see result] export PATH=$PWD/test/scratch/node-linux-x64/bin:$PWD/test/scratch/npm/bin:$PATH TESSERA_STRICT_RUNTIME=1 npm_config_cache=$PWD/test/scratch/cache; cp -R docs test/scratch/clean/ && cp test/docs.test.mjs test/scratch/clean/test/ && cd test/scratch/clean && git add docs/verifier test/docs.test.mjs && git diff --cached --check && git -c user.name=Codex -c user.email=codex@localhost commit -m 'Document offline verification and replay guide examples' && git rev-parse HEAD && git status -sb && npm run check -- test/docs.test.mjs
```
