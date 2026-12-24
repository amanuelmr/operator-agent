"""Adds the rubric hash to a scenario's sealed half, then zips the three files as base64."""
import base64, hashlib, io, json, pathlib, sys, zipfile
import yaml
d = pathlib.Path(__file__).parent / "scenarios" / sys.argv[1]
r = yaml.safe_load((d / "rubric.yaml").read_text())
s = yaml.safe_load((d / "sealed.yaml").read_text())
s["grader"]["rubric_ref"] = "sha256:" + hashlib.sha256(json.dumps(r, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
(d / "sealed.yaml").write_text(yaml.safe_dump(s, sort_keys=False, allow_unicode=True, width=110))
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for n in ("scenario.yaml", "sealed.yaml", "rubric.yaml"):
        z.write(d / n, n)
out = pathlib.Path("/private/tmp/claude-501/s/334788123352/scratchpad") / f"{sys.argv[1]}.zip.b64"
out.write_text(base64.b64encode(buf.getvalue()).decode())
print(out, len(out.read_text()))
