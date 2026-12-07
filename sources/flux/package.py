"""Package a new Synthetiq Flux release from sources/flux/SynthetiqFlux.js.

usage: python3 sources/flux/package.py <new-version> --note "<changelog line>" [--date YYYY-MM-DD]

Generalised from the beta.14 packaging script (make_zips_beta14.py), without the shared bundle:
- template: the Flux package catalogue.json currently lists;
- modules/Synthetiq-Flux-<new-version>.zip: that package's module.json with only the version
  fields changed (anigo block and everything else kept byte for byte), and index.js from
  sources/flux/SynthetiqFlux.js; same member order, fixed timestamp (the --date, default today
  UTC, at 00:00:00) and attributes, so the zip is reproducible;
- catalogue.json: the Flux entry's file and version updated and the note prepended to its changelog.
Refuses to overwrite an existing package (published packages are immutable). Prints sha256 sums.
"""
import argparse, collections, datetime, hashlib, json, os, re, sys, zipfile

MODULE_ID = "synthetiq-anime-direct"
ORDER = ["module.json", "index.js"]
HERE = os.path.dirname(os.path.abspath(__file__))

p = argparse.ArgumentParser()
p.add_argument("version")
p.add_argument("--note", required=True, help="changelog line, conventionally starting with '<version>: '")
p.add_argument("--date", help="YYYY-MM-DD for the zip timestamps (default: today, UTC)")
p.add_argument("--repo", default=os.path.normpath(os.path.join(HERE, "..", "..")))
p.add_argument("--source", default=os.path.join(HERE, "SynthetiqFlux.js"))
a = p.parse_args()

if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z.+-]{0,99}", a.version):
    sys.exit("version must be a plain version string")
day = datetime.date.fromisoformat(a.date) if a.date else datetime.datetime.now(datetime.timezone.utc).date()
STAMP = (day.year, day.month, day.day, 0, 0, 0)
sha = lambda b: hashlib.sha256(b).hexdigest()

cat_path = os.path.join(a.repo, "catalogue.json")
cat_raw = open(cat_path, encoding="utf-8").read()
cat = json.loads(cat_raw, object_pairs_hook=collections.OrderedDict)
assert json.dumps(cat, indent=2, ensure_ascii=False) + "\n" == cat_raw, "catalogue.json is not in canonical form"
entries = [e for e in cat["modules"] if e.get("moduleId") == MODULE_ID]
assert len(entries) == 1, "catalogue.json must list Flux (%s) exactly once" % MODULE_ID
entry = entries[0]

old = zipfile.ZipFile(os.path.join(a.repo, entry["file"]))
assert old.namelist() == ORDER, old.namelist()
raw = old.read("module.json")
m = json.loads(raw, object_pairs_hook=collections.OrderedDict)
# Re-serialising the current manifest unchanged must reproduce its bytes, so the only diff is the version.
assert (json.dumps(m, indent=2, ensure_ascii=False) + "\n").encode() == raw, "module.json is not in canonical form"
assert m["id"] == MODULE_ID and "anigo" in m
for k in ("moduleVersion", "version"):
    if k in m:
        m[k] = a.version
files = {"module.json": (json.dumps(m, indent=2, ensure_ascii=False) + "\n").encode(),
         "index.js": open(a.source, "rb").read()}
files["index.js"].decode("utf-8")  # AniGo refuses a non-UTF-8 script

name = "Synthetiq-Flux-%s.zip" % a.version
dest = os.path.join(a.repo, "modules", name)
if os.path.exists(dest):
    sys.exit(dest + " exists (packages are immutable; pick a new version)")
with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
    for n in ORDER:
        zi = zipfile.ZipInfo(n, STAMP)
        zi.compress_type = zipfile.ZIP_DEFLATED
        zi.create_system = 3
        zi.external_attr = 0o644 << 16
        z.writestr(zi, files[n])

entry["file"] = "modules/" + name
entry["version"] = a.version
entry["changelog"] = [a.note] + list(entry.get("changelog", []))
open(cat_path, "w", encoding="utf-8").write(json.dumps(cat, indent=2, ensure_ascii=False) + "\n")

print(name, sha(open(dest, "rb").read()))
print("index.js", sha(files["index.js"]))
print("module.json", sha(files["module.json"]))
print("catalogue.json: Flux now lists %s" % entry["file"])
