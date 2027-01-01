"""Isolated synthetic-git acceptance tests for local memory."""
import hashlib, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path

SCRIPT=Path(__file__).resolve().parents[1]/"devbrain_memory.py"
LAUNCHER=SCRIPT.with_name("run_devbrain_memory.ps1")
KN={"schema_version":1,"id":"k1","key":"queue-owner","kind":"fact","topic":"queue","summary":"Queue ownership stays backend controlled","tags":["queue"],"scope":"repo","source_type":"source","evidence_summary":"Verified source contract","anchors":["source.py"],"supersedes":[]}
CP={"goal":"Inspect queue ownership","status":"in_progress","allowed_paths":["src"],"denied_paths":["secrets"],"completed":[],"next_step":"Read service","blockers":[],"artifacts":[],"validation_reported":False}

class MemoryTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory(); self.base=Path(self.tmp.name); self.root=self.base/"repo"; self.root.mkdir()
  subprocess.run(["git","init","-q",str(self.root)],check=True); subprocess.run(["git","-C",str(self.root),"config","user.email","test@example.invalid"],check=True); subprocess.run(["git","-C",str(self.root),"config","user.name","Test"],check=True)
  (self.root/"source.py").write_text("x = 1\n"); subprocess.run(["git","-C",str(self.root),"add","source.py"],check=True); subprocess.run(["git","-C",str(self.root),"commit","-qm","init"],check=True)
 def tearDown(self): self.tmp.cleanup()
 def runmem(self,action,obj=None,cwd=None,expected=0,extra=()):
  args=[sys.executable,str(SCRIPT),action,*extra]; input_data=json.dumps(obj or {}).encode()
  if action=="begin" and obj is not None:
   payload=self.root/".begin-input.json"; payload.write_bytes(input_data); args.extend(("--input-file",str(payload))); input_data=None
  p=subprocess.run(args,cwd=cwd or self.root,input=input_data,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  self.assertEqual(p.returncode,expected,p.stderr.decode()); return json.loads(p.stdout or p.stderr)
 def capture(self,task="alpha",rev=0,idem=None,knowledge=None,checkpoint=None):
  return self.runmem("capture",{"task_id":task,"expected_revision":rev,"checkpoint":checkpoint or CP,"knowledge":knowledge or [KN],"idempotency_key":idem})
 def curated(self, item=None):
  item=item or dict(KN,id="curated-api",key="api-origin",topic="api",summary="API requests use the anchored runtime origin",tags=["API","origin"],anchors=[{"path":"source.py","sha256":hashlib.sha256((self.root/"source.py").read_bytes()).hexdigest()}])
  path=self.root/"docs"/"devbrain"/"memory"/"curated.json"; path.parent.mkdir(parents=True,exist_ok=True)
  path.write_text(json.dumps({"schema_version":1,"knowledge":[item]}),encoding="utf-8")
  subprocess.run(["git","-C",str(self.root),"add",str(path.relative_to(self.root))],check=True)
  subprocess.run(["git","-C",str(self.root),"commit","-qm","add curated fixture"],check=True)
  return item
 def test_begin_creates_id_and_checkpoint_then_new_process_recalls(self):
  b=self.runmem("begin",{"goal":"Check a contract"}); self.assertTrue(b["task_id"]); self.assertEqual(b["revision"],1)
  r=self.runmem("recall",cwd=self.root,extra=("--task-id",b["task_id"])); self.assertEqual(r["checkpoint"]["goal"],"Check a contract")
  self.capture(b["task_id"],rev=1,checkpoint=CP)
  r=self.runmem("recall",extra=("--task-id",b["task_id"])); self.assertEqual(r["checkpoint"]["completed"],CP["completed"]); self.assertEqual(r["checkpoint"]["next_step"],CP["next_step"]); self.assertEqual(r["checkpoint"]["validation_reported"],CP["validation_reported"])
 def test_revision_cas_noop_and_key_mismatch(self):
  self.assertEqual(self.capture(idem="one")["result"],"OK")
  self.assertEqual(self.capture(idem="one")["result"],"NOOP")
  self.capture(rev=1,checkpoint=dict(CP,next_step="Later"),idem="two")
  (self.root/"source.py").unlink()
  repeated=self.capture(rev=0,idem="one"); self.assertEqual(repeated["result"],"NOOP"); self.assertEqual(repeated["revision"],2); self.assertEqual(repeated["operation_revision"],1)
  changed=dict(KN,summary="Different content")
  conflict=self.capture(rev=0); self.assertEqual(conflict["result"],"CONFLICT"); self.assertEqual(conflict["current_revision"],2)
  p=subprocess.run([sys.executable,str(SCRIPT),"capture"],cwd=self.root,input=json.dumps({"task_id":"alpha","expected_revision":0,"checkpoint":CP,"knowledge":[changed],"idempotency_key":"one"}).encode(),capture_output=True)
  self.assertEqual(p.returncode,2); self.assertNotIn(b"Different content",p.stderr)
 def test_begin_idempotency_reuses_task_without_rewinding_checkpoint(self):
  first=self.runmem("begin",{"goal":"Start this task","idempotency_key":"begin-once"})
  self.assertEqual(first["result"],"OK")
  self.capture(first["task_id"],rev=1,checkpoint=dict(CP,next_step="Continue from saved state"))
  repeated=self.runmem("begin",{"goal":"Start this task","idempotency_key":"begin-once"})
  self.assertEqual(repeated["result"],"NOOP"); self.assertEqual(repeated["task_id"],first["task_id"])
  self.assertEqual(repeated["revision"],2); self.assertEqual(repeated["checkpoint"]["next_step"],"Continue from saved state")
  p=self.runmem("begin",{"goal":"Different request","idempotency_key":"begin-once"},expected=2)
  self.assertEqual(p["error"],"idempotency key content mismatch")
 def test_task_isolation_linked_worktrees_and_portable_export(self):
  private=dict(KN,id="private-one",key="private-one",scope="task",topic="private",summary="Needle other task detail")
  self.capture("one",knowledge=[private],checkpoint=dict(CP,goal="Task one",next_step="One next step")); self.capture("two",checkpoint=dict(CP,goal="Task two Needle",next_step="Two next step"))
  linked=self.base/"linked"; linked2=self.base/"linked2"
  subprocess.run(["git","-C",str(self.root),"worktree","add","-qb","branch1",str(linked)],check=True)
  subprocess.run(["git","-C",str(self.root),"worktree","add","-qb","branch2",str(linked2)],check=True)
  for query in ((), ("--query","Needle")):
   with self.subTest(query=query):
    own=self.runmem("recall",cwd=linked,extra=("--task-id","one",*query))
    self.assertEqual((own["checkpoint"]["goal"],own["checkpoint"]["next_step"],own["revision"]),("Task one","One next step",1))
    self.assertEqual(own["active_tasks"],[])
  other=self.runmem("recall",cwd=linked2,extra=("--task-id","two")); self.assertEqual(other["checkpoint"]["goal"],"Task two Needle"); self.assertEqual(other["active_tasks"],[])
  missing=self.runmem("recall",extra=("--task-id","missing")); self.assertIsNone(missing["checkpoint"]); self.assertEqual(missing["active_tasks"],[])
  discovery=self.runmem("recall",extra=("--query","Needle")); self.assertIsNone(discovery["checkpoint"]); self.assertLessEqual(len(discovery["active_tasks"]),2)
  self.assertEqual([item["task_id"] for item in discovery["active_tasks"]],["two"])
  self.assertNotIn("private-one",[item["id"] for item in discovery["knowledge"]])
 def test_invalid_empty_task_ids_do_not_fall_back_to_discovery(self):
  self.capture("active",checkpoint=dict(CP,goal="Active task should not be suggested"))
  for task_id in ("", "   "):
   with self.subTest(task_id=repr(task_id)):
    result=self.runmem("recall",extra=("--task-id",task_id),expected=2)
    self.assertIn("error",result)
  ex=self.runmem("export"); text=json.dumps(ex); self.assertNotIn(str(self.root),text); self.assertNotIn("task_id",text); self.assertNotIn("event_id",text)
 def test_incomplete_writes_leave_previous_checkpoint_readable(self):
  self.capture("recover",checkpoint=dict(CP,next_step="Last durable point"))
  common=subprocess.check_output(["git","-C",str(self.root),"rev-parse","--path-format=absolute","--git-common-dir"],text=True).strip()
  store=Path(common)/"devbrain-memory"/"v1"; (store/".lock").write_bytes(b"")
  self.capture("after-interrupted-lock")
  (store/"records"/".tmp-interrupted").write_text('{"partial":',encoding="utf-8")
  recovered=self.runmem("recall",extra=("--task-id","recover"))
  self.assertEqual(recovered["checkpoint"]["next_step"],"Last durable point"); self.assertEqual(recovered["status"],"OK")
  self.assertEqual((store/".lock").read_bytes(),b"0")
 def test_anchor_safety_and_provenance(self):
  self.capture("anchored")
  (self.root/"source.py").write_text("changed\n"); subprocess.run(["git","-C",str(self.root),"add","source.py"],check=True); subprocess.run(["git","-C",str(self.root),"commit","-qm","change anchor"],check=True)
  r=self.runmem("recall",extra=("--query","queue")); self.assertEqual(r["knowledge"][0]["provenance_state"],"source_changed"); self.assertNotIn("summary",r["knowledge"][0]); self.assertFalse(r["knowledge"][0]["current_assertion"])
  self.assertNotIn("k1",[k["id"] for k in self.runmem("export")["knowledge"]])
  for bad in ("../outside","/tmp/private"):
   k=dict(KN,anchors=[bad]); p=subprocess.run([sys.executable,str(SCRIPT),"capture"],cwd=self.root,input=json.dumps({"task_id":"bad","expected_revision":0,"checkpoint":CP,"knowledge":[k]}).encode(),capture_output=True); self.assertEqual(p.returncode,2)
  outside=self.base/"outside.txt"; outside.write_text("must not read")
  link=self.root/"escape.txt"
  try: link.symlink_to(outside)
  except (OSError,NotImplementedError): pass
  else:
   k=dict(KN,anchors=["escape.txt"]); p=subprocess.run([sys.executable,str(SCRIPT),"capture"],cwd=self.root,input=json.dumps({"task_id":"symlink","expected_revision":0,"checkpoint":CP,"knowledge":[k]}).encode(),capture_output=True); self.assertEqual(p.returncode,2); self.assertNotIn(b"must not read",p.stderr)
  (self.root/".env").write_text("secret")
  self.assertEqual(self.runmem("capture",{"task_id":"bad","expected_revision":0,"checkpoint":CP,"knowledge":[dict(KN,anchors=[".env"] )]},expected=2)["error"],"anchor path rejected")
  token_source=self.root/"telegram_staff_link_tokens.py"; token_source.write_text("table = 'telegram_staff_link_tokens'\n",encoding="utf-8")
  token_fact=dict(KN,id="token-schema-source",key="token-schema",summary="Token schema is source-backed",anchors=[token_source.name])
  self.assertEqual(self.capture("token-schema",knowledge=[token_fact])["result"],"OK")
  token_dir=self.root/"tokens"; token_dir.mkdir(); (token_dir/"schema.py").write_text("table = 'tokens'\n",encoding="utf-8")
  blocked=self.runmem("capture",{"task_id":"blocked-token-dir","expected_revision":0,"checkpoint":CP,"knowledge":[dict(KN,id="blocked-token-dir",anchors=["tokens/schema.py"])]},expected=2)
  self.assertEqual(blocked["error"],"anchor path rejected")
  nested=self.root/".env.local"; nested.mkdir(); (nested/"config.py").write_text("placeholder")
  self.assertEqual(self.runmem("capture",{"task_id":"bad-dir","expected_revision":0,"checkpoint":CP,"knowledge":[dict(KN,anchors=[".env.local/config.py"])]},expected=2)["error"],"anchor path rejected")
 def test_sensitive_payload_not_echoed_and_corrupt_degraded(self):
  phone=self.root/"phone-input.json"; phone.write_bytes(b'{"goal":"phone +998901234567"}')
  p=subprocess.run([sys.executable,str(SCRIPT),"begin","--input-file",str(phone)],cwd=self.root,capture_output=True)
  self.assertEqual(p.returncode,2); self.assertNotIn(b"+998901234567",p.stderr)
  email=self.root/"email-input.json"; email.write_bytes(b'{"goal":"contact a@example.com"}')
  p=subprocess.run([sys.executable,str(SCRIPT),"begin","--input-file",str(email)],cwd=self.root,capture_output=True)
  self.assertEqual(p.returncode,2); self.assertNotIn(b"a@example.com",p.stderr)
  self.runmem("status")
  common=subprocess.check_output(["git","-C",str(self.root),"rev-parse","--path-format=absolute","--git-common-dir"],text=True).strip()
  rec=Path(common)/"devbrain-memory"/"v1"/"records"; rec.mkdir(parents=True,exist_ok=True); (rec/"truncated.json").write_text("{")
  self.assertEqual(self.runmem("status")["status"],"DEGRADED")
  malformed={"event_id":"badshape","task_id":"badshape","revision":1,"parent_event_id":None,"created_at":"now","worktree":str(self.root),"branch":"main","head":"test","checkpoint":"not-an-object","knowledge":[],"idempotency_key":None,"request_digest":None}
  (rec/"badshape.json").write_text(json.dumps(malformed),encoding="utf-8")
  self.assertEqual(self.runmem("status")["status"],"DEGRADED")
 def test_dirty_and_missing_sources_are_not_current_assertions(self):
  (self.root/"source.py").write_text("dirty\n")
  self.capture("dirty")
  r=self.runmem("recall",extra=("--task-id","dirty")); self.assertEqual(r["knowledge"][0]["provenance_state"],"worktree_only"); self.assertFalse(r["knowledge"][0]["current_assertion"]); self.assertEqual(r["knowledge"][0]["scope"],"worktree")
  linked=self.base/"dirty-linked"; subprocess.run(["git","-C",str(self.root),"worktree","add","-qb","dirty-branch",str(linked)],check=True)
  shared=self.runmem("recall",cwd=linked,extra=("--task-id","dirty")); self.assertEqual(shared["knowledge"][0]["provenance_state"],"worktree_only"); self.assertFalse(shared["knowledge"][0]["current_assertion"])
  self.capture("missing",rev=0)
  (self.root/"source.py").unlink()
  r=self.runmem("recall",extra=("--task-id","missing")); self.assertEqual(r["knowledge"][0]["provenance_state"],"source_missing"); self.assertNotIn("summary",r["knowledge"][0])
 def test_duplicate_key_conflict_and_supersedes(self):
  self.capture("knowledge",knowledge=[KN])
  changed=dict(KN,id="k2",summary="Different summary",supersedes=[])
  self.capture("knowledge",rev=1,knowledge=[changed])
  self.assertIn("queue-owner",self.runmem("recall",extra=("--query","queue"))["conflicts"])
  replacement=dict(KN,id="k3",summary="Resolved summary",supersedes=["k1","k2"])
  self.capture("knowledge",rev=2,knowledge=[replacement])
  self.assertNotIn("queue-owner",self.runmem("recall",extra=("--query","queue"))["conflicts"])
  wrong_key=dict(KN,id="k4",key="unrelated",supersedes=["k3"])
  invalid=self.runmem("capture",{"task_id":"knowledge","expected_revision":3,"checkpoint":CP,"knowledge":[wrong_key]},expected=2)
  self.assertEqual(invalid["error"],"supersedes key mismatch")
 def test_source_facts_need_anchors_but_user_decisions_do_not(self):
  invalid=dict(KN,anchors=[])
  result=self.runmem("capture",{"task_id":"unanchored","expected_revision":0,"checkpoint":CP,"knowledge":[invalid]},expected=2)
  self.assertEqual(result["error"],"source-backed knowledge requires an anchor")
  decision=dict(KN,id="user-decision",key="memory-boundary",kind="decision",source_type="user_evidence",topic="memory",summary="Keep local memory advisory",evidence_summary="Explicit user decision",scope="repo",anchors=[])
  self.assertEqual(self.capture("decision",knowledge=[decision])["result"],"OK")
  recalled=self.runmem("recall",extra=("--task-id","decision"))["knowledge"][0]
  self.assertFalse(recalled["current_assertion"]); self.assertEqual(recalled["provenance_state"],"sources_match")
 def test_schema_values_and_revision_parent_integrity(self):
  self.capture("other-active",checkpoint=dict(CP,goal="Valid active task"))
  invalid=dict(KN,scope="anywhere")
  p=subprocess.run([sys.executable,str(SCRIPT),"capture"],cwd=self.root,input=json.dumps({"task_id":"bad-scope","expected_revision":0,"checkpoint":CP,"knowledge":[invalid]}).encode(),capture_output=True)
  self.assertEqual(p.returncode,2)
  self.capture("chain"); self.capture("chain",rev=1,checkpoint=dict(CP,next_step="second"))
  common=subprocess.check_output(["git","-C",str(self.root),"rev-parse","--path-format=absolute","--git-common-dir"],text=True).strip()
  rec=Path(common)/"devbrain-memory"/"v1"/"records"
  for f in rec.glob("*.json"):
   e=json.loads(f.read_text())
   if e.get("task_id")=="chain" and e.get("revision")==2: e["parent_event_id"]="wrong-parent"; f.write_text(json.dumps(e))
  self.assertEqual(self.runmem("status")["status"],"DEGRADED")
  r=self.runmem("recall",extra=("--task-id","chain")); self.assertEqual(r["status"],"DEGRADED"); self.assertEqual(r["task_error"],"revision_chain_invalid"); self.assertIsNone(r["checkpoint"]); self.assertEqual(r["active_tasks"],[])
 def test_ignored_anchors_and_task_scoped_recall(self):
  (self.root/".gitignore").write_text("ignored.py\n"); subprocess.run(["git","-C",str(self.root),"add",".gitignore"],check=True); subprocess.run(["git","-C",str(self.root),"commit","-qm","ignore fixture"],check=True)
  (self.root/"ignored.py").write_text("private local source\n")
  ignored=dict(KN,id="ignored",anchors=["ignored.py"]); self.capture("ignored-task",knowledge=[ignored])
  local=self.runmem("recall",extra=("--task-id","ignored-task")); self.assertEqual(local["knowledge"][0]["provenance_state"],"worktree_only")
  linked=self.base/"ignored-linked"; subprocess.run(["git","-C",str(self.root),"worktree","add","-qb","ignored-branch",str(linked)],check=True)
  cross=self.runmem("recall",cwd=linked,extra=("--task-id","ignored-task")); self.assertEqual(cross["knowledge"][0]["provenance_state"],"source_missing"); self.assertNotIn("summary",cross["knowledge"][0])
  task_fact=dict(KN,id="task-fact",key="registrar-private-note",scope="task",topic="registrar",summary="Task-only persistence note")
  self.capture("registrar-task",knowledge=[task_fact],checkpoint=dict(CP,goal="Registrar partial payment persistence"))
  global_recall=self.runmem("recall",extra=("--query","registrar persistence"))
  self.assertNotIn("task-fact",[item["id"] for item in global_recall["knowledge"]]); self.assertEqual(global_recall["active_tasks"][0]["task_id"],"registrar-task")
  exact=self.runmem("recall",extra=("--task-id","registrar-task")); self.assertEqual(exact["knowledge"][0]["id"],"task-fact"); self.assertFalse(exact["knowledge"][0]["current_assertion"])
  worktree_fact=dict(KN,id="worktree-fact",key="local-observation",scope="worktree")
  self.capture("worktree-task",knowledge=[worktree_fact])
  local=self.runmem("recall",cwd=self.root,extra=("--task-id","worktree-task")); self.assertEqual(local["knowledge"][0]["provenance_state"],"sources_match"); self.assertFalse(local["knowledge"][0]["current_assertion"])
  remote=self.runmem("recall",cwd=linked,extra=("--task-id","worktree-task")); self.assertEqual(remote["knowledge"][0]["provenance_state"],"worktree_only")
 def test_begin_response_omits_nested_knowledge_when_needed(self):
  long=dict(KN,summary="huge "+"x"*1100,evidence_summary="e"*1000,anchors=["source.py"])
  for i in range(5): self.capture(f"large{i}",knowledge=[dict(long,id=f"large{i}",key=f"huge-key-{i}")])
  result=self.runmem("begin",{},extra=("--query","huge")); encoded=json.dumps(result,separators=(",",":")).encode()
  self.assertLessEqual(len(encoded),8192); self.assertGreater(result.get("omitted_count",0),0)
  stdout=subprocess.run([sys.executable,str(SCRIPT),"recall","--query","huge"],cwd=self.root,capture_output=True,check=True).stdout
  self.assertLessEqual(len(stdout),8192)
 def test_begin_discovers_repository_knowledge_without_other_task_hints(self):
  self.capture("older-task",checkpoint=dict(CP,goal="Unrelated assignment"))
  repo_fact=dict(KN,id="repo-startup",key="repo-startup",topic="startup",summary="Startup discovery guidance for this repository")
  self.capture("repo-fact",knowledge=[repo_fact],checkpoint=dict(CP,goal="Repository knowledge source",status="completed"))
  result=self.runmem("begin",{"goal":"Start startup work","query":"startup"})
  self.assertEqual(result["recall"]["active_tasks"],[])
  self.assertEqual(result["recall"]["knowledge"][0]["id"],"repo-startup")
 def test_unicode_topics_rank_knowledge(self):
  russian=dict(KN,id="ru",key="\u043e\u0447\u0435\u0440\u0435\u0434\u044c-\u0432\u0440\u0430\u0447\u0430",topic="\u043e\u0447\u0435\u0440\u0435\u0434\u044c",summary="\u0412\u043b\u0430\u0434\u0435\u043b\u0435\u0446 \u043e\u0447\u0435\u0440\u0435\u0434\u0438 \u043e\u043f\u0440\u0435\u0434\u0435\u043b\u044f\u0435\u0442\u0441\u044f \u0441\u0435\u0440\u0432\u0435\u0440\u043e\u043c",tags=["\u0440\u0435\u0433\u0438\u0441\u0442\u0440\u0430\u0442\u0443\u0440\u0430"],anchors=["source.py"])
  self.capture("russian",knowledge=[russian])
  result=self.runmem("recall",extra=("--query","\u0440\u0435\u0433\u0438\u0441\u0442\u0440\u0430\u0442\u0443\u0440\u0430"))
  self.assertEqual(result["knowledge"][0]["id"],"ru")
 def test_portable_lf_pin_accepts_git_crlf_checkout_only_when_clean(self):
  def git(*args):
   subprocess.run(["git","-C",str(self.root),*args],check=True,capture_output=True)
  (self.root/".gitattributes").write_text("source.py text eol=crlf\n")
  git("add",".gitattributes")
  git("commit","-qm","force CRLF in the checkout")
  source=self.root/"source.py"
  source.unlink()
  git("restore","source.py")
  self.assertEqual(source.read_bytes(),b"x = 1\r\n")
  pin=hashlib.sha256(b"x = 1\n").hexdigest()
  self.curated(dict(KN,anchors=[{"path":"source.py","sha256":pin}]))
  self.assertEqual(self.runmem("status")["curated_freshness"]["sources_match"],1)
  self.assertEqual(len(self.runmem("export")["knowledge"]),1)
  self.assertTrue(self.runmem("recall",extra=("--query","queue",))["knowledge"][0]["current_assertion"])
  source.write_bytes(b"x = 2\r\n")
  self.assertEqual(self.runmem("status")["curated_freshness"]["worktree_only"],1)
  self.assertEqual(self.runmem("export")["knowledge"],[])
 def test_one_dirty_source_does_not_disqualify_the_other_record(self):
  self.curated()
  path=self.root/"docs/devbrain/memory/curated.json"
  other=self.root/"another.py"
  other.write_bytes(b"initial")
  data=json.loads(path.read_text(encoding="utf-8"))
  data["knowledge"].append(dict(KN, anchors=[{"path":"another.py","sha256":hashlib.sha256(b"initial").hexdigest()}]))
  path.write_text(json.dumps(data),encoding="utf-8")
  subprocess.run(["git","add","another.py","docs/devbrain/memory/curated.json"],cwd=self.root,check=True)
  subprocess.run(["git","commit","-qm","two independent records"],cwd=self.root,check=True)
  self.assertEqual(self.runmem("status")["curated_freshness"]["sources_match"],2)
  other.write_bytes(b"local edit")
  counts=self.runmem("status")["curated_freshness"]
  self.assertEqual((counts["sources_match"],counts["worktree_only"]),(1,1))
  self.assertEqual([item["key"] for item in self.runmem("export")["knowledge"]],["api-origin"])
 def test_curated_memory_is_portable_ranked_and_source_checked(self):
  item=self.curated()
  result=self.runmem("recall",extra=("--query","API origin"))
  self.assertEqual(result["knowledge"][0]["id"],item["id"]); self.assertEqual(result["knowledge"][0]["origin"],"curated")
  self.assertTrue(result["knowledge"][0]["current_assertion"])
  self.assertEqual(self.runmem("status")["curated_count"],1)
  self.assertEqual(self.runmem("status")["curated_freshness"],{"sources_match":1,"source_changed":0,"source_missing":0,"worktree_only":0})
  self.assertIn(item["id"],[record["id"] for record in self.runmem("export")["knowledge"]])
  linked=self.base/"curated-linked"; subprocess.run(["git","-C",str(self.root),"worktree","add","-qb","curated-branch",str(linked)],check=True)
  self.assertEqual(self.runmem("recall",cwd=linked,extra=("--query","API origin"))["knowledge"][0]["id"],item["id"])
  replacement=dict(KN,id="curated-api-replacement",key="api-origin",topic="api",summary="Replacement API origin note",tags=["API","origin"],anchors=["source.py"],supersedes=[item["id"]])
  self.capture("curated-fix",knowledge=[replacement])
  self.assertNotIn(item["id"],[record["id"] for record in self.runmem("recall",extra=("--query","API origin"))["knowledge"]])
 def test_curated_dirty_or_stale_anchor_is_not_current_and_invalid_file_degrades(self):
  item=self.curated()
  (self.root/"source.py").write_text("local uncommitted source\n")
  local=self.runmem("recall",extra=("--query","API origin"))["knowledge"][0]
  self.assertEqual(local["provenance_state"],"worktree_only"); self.assertFalse(local["current_assertion"]); self.assertEqual(local["scope"],"worktree")
  linked=self.base/"curated-clean-reader"; subprocess.run(["git","-C",str(self.root),"worktree","add","-qb","curated-clean-branch",str(linked)],check=True)
  (linked/"source.py").write_text("committed source changed\n"); subprocess.run(["git","-C",str(linked),"add","source.py"],check=True); subprocess.run(["git","-C",str(linked),"commit","-qm","stale curated anchor"],check=True)
  changed=self.runmem("recall",cwd=linked,extra=("--query","API origin"))["knowledge"][0]
  self.assertEqual(changed["provenance_state"],"source_changed"); self.assertNotIn("summary",changed)
  status=self.runmem("status",cwd=linked)
  self.assertEqual(status["status"],"OK")
  self.assertEqual(status["curated_freshness"]["source_changed"],1)
  self.assertEqual(self.runmem("export",cwd=linked)["knowledge"],[])
  (linked/"source.py").unlink()
  self.assertEqual(self.runmem("status",cwd=linked)["curated_freshness"]["source_missing"],1)
  missing=self.runmem("recall",cwd=linked,extra=("--query","API origin"))["knowledge"][0]
  self.assertEqual(missing["provenance_state"],"source_missing"); self.assertNotIn("summary",missing)
  (self.root/"docs"/"devbrain"/"memory"/"curated.json").write_text("{",encoding="utf-8")
  status=self.runmem("status"); self.assertEqual(status["status"],"DEGRADED"); self.assertIn("curated.json:invalid",status["errors"])
 def test_uncommitted_curated_file_is_only_a_worktree_hint(self):
  self.curated()
  path=self.root/"docs"/"devbrain"/"memory"/"curated.json"
  data=json.loads(path.read_text(encoding="utf-8")); data["knowledge"][0]["summary"]="Uncommitted curated note"
  path.write_text(json.dumps(data),encoding="utf-8")
  item=self.runmem("recall",extra=("--query","API origin"))["knowledge"][0]
  self.assertEqual(self.runmem("status")["curated_freshness"]["worktree_only"],1)
  self.assertEqual(item["provenance_state"],"worktree_only"); self.assertEqual(item["scope"],"worktree"); self.assertFalse(item["current_assertion"])
 def test_exact_task_recall_uses_checkpoint_goal_and_keeps_task_local_knowledge(self):
  api_item=self.curated()
  source_hash=hashlib.sha256((self.root/"source.py").read_bytes()).hexdigest()
  queue_item=dict(KN,id="curated-queue",key="queue-owner",topic="queue",summary="Queue identity and ordering are backend-owned",tags=["queue","identity"],anchors=[{"path":"source.py","sha256":source_hash}])
  curated_path=self.root/"docs"/"devbrain"/"memory"/"curated.json"
  curated_data=json.loads(curated_path.read_text(encoding="utf-8")); curated_data["knowledge"].append(queue_item)
  curated_path.write_text(json.dumps(curated_data),encoding="utf-8")
  subprocess.run(["git","-C",str(self.root),"add",str(curated_path.relative_to(self.root))],check=True)
  subprocess.run(["git","-C",str(self.root),"commit","-qm","add unrelated curated fixture"],check=True)

  goal="Inspect frontend API and WebSocket origin resolution"
  task=self.runmem("begin",{"goal":goal,"query":goal})
  exact=self.runmem("recall",extra=("--task-id",task["task_id"]))
  self.assertEqual([item["id"] for item in exact["knowledge"]],[api_item["id"]])
  self.assertEqual(exact["checkpoint"]["goal"],goal)
  self.assertEqual(exact["active_tasks"],[])

  local=dict(KN,id="task-local",key="task-local",scope="task",topic="registrar",summary="Task-local registrar note")
  shared=dict(KN,id="shared-gate-lesson",key="gate-path-parsing",kind="lesson",topic="agent-gate",summary="Gate path parsing preserves explicit companion scope",tags=["gate","path","scope"],anchors=[{"path":"source.py","sha256":source_hash}])
  private=dict(KN,id="other-task-private",key="private-gate-note",scope="task",topic="agent-gate",summary="Private gate path parsing note",tags=["gate","path"])
  self.capture("previous-task",knowledge=[shared,private],checkpoint=dict(CP,goal="Review gate"))
  self.capture("gate-task",knowledge=[local],checkpoint=dict(CP,goal="Fix gate path parsing"))
  local_recall=self.runmem("recall",extra=("--task-id","gate-task"))
  self.assertEqual({item["id"] for item in local_recall["knowledge"]},{"task-local","shared-gate-lesson"})
  self.assertNotIn("other-task-private",[item["id"] for item in local_recall["knowledge"]])
  self.assertEqual(local_recall["checkpoint"]["goal"],"Fix gate path parsing")
  self.assertEqual(local_recall["active_tasks"],[])

  unknown=self.runmem("recall",extra=("--task-id","unknown-task"))
  self.assertEqual(unknown["knowledge"],[])
  self.assertEqual(unknown["active_tasks"],[])
 def test_short_symbol_beats_goal_overlap_before_the_limit(self):
  goal="Investigate warehouse stock shipping dispatch container"
  distractors=[dict(KN,id=f"z{i}",key=f"noise-{i}",summary=goal+" ArchiveWidget ArchiveWidgetInfo",evidence_summary="prefix_list_entries_suffix") for i in range(6)]
  self.capture("target",knowledge=distractors[:3],checkpoint=dict(CP,goal=goal))
  self.capture("other",knowledge=distractors[3:])
  wanted=dict(KN,id="a-hit",key="dispatch-api",summary="The public inventory contract",evidence_summary="Verified Widget and list_entries in the pinned source.")
  self.capture("source",knowledge=[wanted])
  for symbol in ("Widget","list_entries"):
   with self.subTest(symbol=symbol):
    result=self.runmem("recall",extra=("--task-id","target","--query",symbol))
    self.assertEqual(result["knowledge"][0]["id"],"a-hit")
    self.assertEqual(len(result["knowledge"]),5)
    self.assertEqual(result["omitted_count"],2)
    self.assertEqual(result["active_tasks"],[])
    self.assertLessEqual(len(json.dumps(result,separators=(",",":")).encode()),8192)
    self.assertNotIn("_rank",result["knowledge"][0])
    self.assertEqual(self.runmem("recall",extra=("--query",symbol))["knowledge"][0]["id"],"a-hit")
  self.assertEqual(self.runmem("recall",extra=("--query","Wid"))["knowledge"],[])
  self.assertEqual(self.runmem("recall",extra=("--query","list_ent"))["knowledge"],[])

 def test_symbol_evidence_cannot_revive_stale_or_private_knowledge(self):
  public=dict(KN,id="public",key="public-symbol",evidence_summary="Pinned QuickCheck declaration")
  private=dict(public,id="private",key="private-symbol",scope="task")
  self.capture("other",knowledge=[public,private])
  self.capture("exact",knowledge=[dict(KN,id="own",key="own-note",scope="task")],checkpoint=dict(CP,goal="Unrelated work"))
  args=("--task-id","exact","--query","QuickCheck")
  result=self.runmem("recall",extra=args)
  self.assertEqual(result["knowledge"][0]["id"],"public")
  self.assertNotIn("private",[k["id"] for k in result["knowledge"]])
  (self.root/"source.py").write_text("x = 2\n")
  result=self.runmem("recall",extra=args)
  self.assertEqual(result["knowledge"][0]["id"],"own")
  self.assertFalse(any(k["current_assertion"] for k in result["knowledge"]))

 def test_concurrent_writes_and_many_records_bounded(self):
  ps=[]
  for i in range(3):
   payload={"task_id":f"t{i}","expected_revision":0,"checkpoint":CP,"knowledge":[dict(KN,id=f"k{i}",key=f"key{i}")]}
   ps.append((subprocess.Popen([sys.executable,str(SCRIPT),"capture"],cwd=self.root,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE),payload))
  for proc,payload in ps: proc.stdin.write(json.dumps(payload).encode()); proc.stdin.close(); proc.stdin=None
  for proc,_ in ps:
   stdout,stderr=proc.communicate(timeout=10); self.assertEqual(proc.returncode,0,stderr.decode()); self.assertEqual(json.loads(stdout)["result"],"OK")
  # Competing writes against the same revision must yield one winner.
  race=[]
  for i in range(2):
   payload={"task_id":"race","expected_revision":0,"checkpoint":CP,"knowledge":[dict(KN,id=f"race{i}")]}
   race.append((subprocess.Popen([sys.executable,str(SCRIPT),"capture"],cwd=self.root,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE),payload))
  for proc,payload in race: proc.stdin.write(json.dumps(payload).encode()); proc.stdin.close(); proc.stdin=None
  outcomes=[]
  for proc,_ in race:
   stdout,stderr=proc.communicate(timeout=10); self.assertEqual(proc.returncode,0,stderr.decode()); outcomes.append(json.loads(stdout)["result"])
  self.assertCountEqual(outcomes,["OK","CONFLICT"])
  # Recall output remains bounded even after many independent events.
  common=subprocess.check_output(["git","-C",str(self.root),"rev-parse","--path-format=absolute","--git-common-dir"],text=True).strip()
  records=Path(common)/"devbrain-memory"/"v1"/"records"
  for i in range(1000):
   item=dict(KN,id=f"bulk{i}",kind="decision",source_type="user_evidence",anchors=[])
   e={"event_id":f"bulk-{i}","task_id":f"bulk{i}","revision":1,"parent_event_id":None,"created_at":"now","worktree":str(self.root),"branch":"synthetic","head":"synthetic","checkpoint":CP,"knowledge":[item],"idempotency_key":None,"request_digest":None}
   (records/f"bulk-{i}.json").write_text(json.dumps(e),encoding="utf-8")
  out=self.runmem("recall",extra=("--query","queue")); self.assertLessEqual(len(json.dumps(out,separators=(",",":")).encode()),8192)
 def test_launcher_interface(self):
  if os.name!="nt": self.skipTest("PowerShell wrapper is Windows-only")
  self.capture("seed")
  uppercase_status=subprocess.run(["pwsh","-NoProfile","-File",str(LAUNCHER),"-Action","Status"],cwd=self.root,text=True,capture_output=True,timeout=10)
  self.assertEqual(uppercase_status.returncode,0,uppercase_status.stderr); self.assertEqual(json.loads(uppercase_status.stdout)["status"],"OK")
  p=subprocess.run(["pwsh","-NoProfile","-File",str(LAUNCHER),"-Action","begin","-Query","not-a-match","-Topics","queue"],cwd=self.root,input="{}",text=True,capture_output=True)
  self.assertEqual(p.returncode,0,p.stderr); result=json.loads(p.stdout); self.assertEqual(result["checkpoint"]["goal"],"not-a-match"); self.assertEqual(result["recall"]["knowledge"][0]["key"],"queue-owner")
  for task_id in ("", "   "):
   with self.subTest(task_id=repr(task_id)):
    invalid=subprocess.run(["pwsh","-NoProfile","-File",str(LAUNCHER),"-Action","recall","-TaskId",task_id],cwd=self.root,text=True,capture_output=True,timeout=10)
    self.assertEqual(invalid.returncode,2); self.assertEqual(json.loads(invalid.stderr),{"error":"invalid task_id"})
  exact=subprocess.run(["pwsh","-NoProfile","-File",str(LAUNCHER),"-Action","recall","-TaskId","seed"],cwd=self.root,text=True,capture_output=True,timeout=10)
  self.assertEqual(exact.returncode,0,exact.stderr); exact_result=json.loads(exact.stdout); self.assertEqual(exact_result["checkpoint"]["goal"],CP["goal"]); self.assertEqual(exact_result["active_tasks"],[])
  discovery=subprocess.run(["pwsh","-NoProfile","-File",str(LAUNCHER),"-Action","recall","-Query","queue"],cwd=self.root,text=True,capture_output=True,timeout=10)
  self.assertEqual(discovery.returncode,0,discovery.stderr); self.assertEqual(json.loads(discovery.stdout)["active_tasks"][0]["task_id"],"seed")
  no_stdin=subprocess.run(["pwsh","-NoProfile","-File",str(LAUNCHER),"-Action","begin","-Query","no stdin needed"],cwd=self.root,text=True,capture_output=True,timeout=10)
  self.assertEqual(no_stdin.returncode,0,no_stdin.stderr); self.assertEqual(json.loads(no_stdin.stdout)["checkpoint"]["goal"],"no stdin needed")

if __name__=="__main__": unittest.main()
