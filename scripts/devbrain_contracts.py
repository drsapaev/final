"""Static FastAPI / TypeScript contract checks. Never import the clinic application."""

from __future__ import annotations

import ast
import json
import re
from collections import Counter, defaultdict

from devbrain_index import AdapterError, local_path

SPEC = "backend/openapi.json"
GENERATED = "frontend/src/types/generated/api.ts"
ROUTERS = "backend/app/api/v1/api.py"
MAIN = "backend/app/main.py"
RUNTIME = "frontend/src/api/runtime.ts"
ENDPOINTS = "backend/app/api/v1/endpoints/"
MESSAGES = "backend/app/services/messages_api_service.py"
METHODS = frozenset(
    ["get", "post", "put", "patch", "delete", "head", "options", "trace"]
)
PREFIX = "/api/v1"


def shape(url):
    # A variable is a complete segment. Never drop a prefix or a trailing slash.
    return re.sub(r"(?<=/)\{[^/{}]*\}(?=/|$)", "{}", url)


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise AdapterError("ambiguous_spec")
    return obj


def literal(node, constants=None):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if constants and isinstance(node, ast.Name):
        return constants.get(node.id)
    if isinstance(node, ast.JoinedStr):
        parts = [
            literal(x.value, constants)
            if isinstance(x, ast.FormattedValue)
            and x.format_spec is None
            and x.conversion == -1
            else literal(x)
            for x in node.values
        ]
        if None not in parts:
            return "".join(parts)
    return None


def keyword(call, name, default=None):
    return next((literal(k.value) for k in call.keywords if k.arg == name), default)


def generated_operations(text):
    _, marker, table = text.partition("export type paths = {")
    if not marker:
        return {}
    ops = defaultdict(list)
    for block in re.split(r'(?m)(?=^    "/)', table.split("\n};", 1)[0]):
        path = re.match(r'^    "([^"]+)": \{', block)
        if path:
            for method, oid in re.findall(
                r'(?m)^        (\w+): operations\["([^"]+)"\];', block
            ):
                ops[method, path[1]].append(oid)
    return ops


def default_prefix(text):
    tree = ast.parse(text)
    default = any(
        isinstance(stmt, ast.Assign)
        and ast.unparse(stmt.targets[0]) == "API_V1_STR"
        and isinstance(stmt.value, ast.Call)
        and ast.unparse(stmt.value.func) == "os.getenv"
        and [literal(x) for x in stmt.value.args] == ["API_V1_STR", PREFIX]
        for stmt in tree.body
    )
    registrations = [
        n.lineno
        for n in tree.body
        if isinstance(n, ast.Expr)
        and isinstance(n.value, ast.Call)
        and ast.unparse(n.value.func) == "app.include_router"
        and n.value.args
        and ast.unparse(n.value.args[0]) == "v1_router"
        and any(
            k.arg == "prefix" and ast.unparse(k.value) == "API_V1_STR"
            for k in n.value.keywords
        )
    ]
    return registrations[0] if default and len(registrations) == 1 else None


def router_mounts(text):
    aliases = {}
    mounts = defaultdict(list)
    tree = ast.parse(text)
    for stmt in ast.walk(tree):
        if isinstance(stmt, ast.ImportFrom):
            for alias in stmt.names:
                aliases[alias.asname or alias.name] = f"{stmt.module}.{alias.name}"
    for call in ast.walk(tree):
        if (
            not isinstance(call, ast.Call)
            or not call.args
            or ast.unparse(call.func) != "api_router.include_router"
        ):
            continue
        mod, *rest = ast.unparse(call.args[0]).split(".")
        target = ".".join([aliases.get(mod, mod), *rest]).removeprefix(
            "app.api.v1.endpoints."
        )
        prefix = keyword(call, "prefix", "")
        if prefix is not None:
            mounts[target].append((prefix, call.lineno))
    return mounts


def handlers(files, read, main_line):
    """Support this repository's split routers and explicit re-exports."""
    mounts = router_mounts(read(ROUTERS))
    definitions = defaultdict(list)
    definitions["main.app"].append("")
    mounts["main.app"].append(("", None))
    if "from app.api.v1.endpoints.services_ep import router" in read(
        ENDPOINTS + "services.py"
    ):
        mounts["services_ep.router"] = mounts["services.router"]
    messages = "from app.services.messages_api_service import router" in read(
        ENDPOINTS + "messages.py"
    )
    children, routes = [], []
    for path in sorted(files):
        if path == MAIN:
            owner = "main"
        elif path == MESSAGES and messages:
            owner = "messages"
        elif path.startswith(ENDPOINTS) and path.endswith(".py"):
            owner = path[len(ENDPOINTS) :].split("/")[0].removesuffix(".py")
        else:
            continue
        tree = ast.parse(read(path))
        constants = {
            s.targets[0].id: literal(s.value)
            for s in tree.body
            if isinstance(s, ast.Assign) and isinstance(s.targets[0], ast.Name)
        }
        if path == MAIN and main_line:
            constants["API_V1_STR"] = PREFIX
        for s in tree.body:
            if (
                isinstance(s, (ast.Assign, ast.AnnAssign))
                and isinstance(s.value, ast.Call)
                and ast.unparse(s.value.func).endswith("APIRouter")
            ):
                for t in s.targets if isinstance(s, ast.Assign) else [s.target]:
                    definitions[f"{owner}.{ast.unparse(t)}"].append(
                        keyword(s.value, "prefix", "")
                    )
            if isinstance(s, ast.Expr) and isinstance(s.value, ast.Call):
                call = s.value
                if (
                    ast.unparse(call.func) == "router.include_router"
                    and not call.keywords
                    and call.args
                    and isinstance(call.args[0], ast.Name)
                ):
                    children.append((owner + ".router", owner + "." + call.args[0].id))
            if not isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for dec in s.decorator_list:
                if not isinstance(dec, ast.Call) or not isinstance(
                    dec.func, ast.Attribute
                ):
                    continue
                method = dec.func.attr
                if method not in METHODS:
                    continue
                url = (
                    literal(dec.args[0], constants)
                    if dec.args
                    else keyword(dec, "path")
                )
                explicit = keyword(dec, "operation_id")
                if url is None or (
                    not explicit and any(k.arg == "operation_id" for k in dec.keywords)
                ):
                    continue
                router = owner + "." + ast.unparse(dec.func.value)
                source = {
                    "path": path,
                    "line": s.lineno,
                    "name": s.name,
                    "decorator": dec.lineno,
                }
                hidden = any(
                    k.arg == "include_in_schema" and isinstance(k.value, ast.Constant)
                    and k.value.value is False for k in dec.keywords
                )
                routes.append((router, method, url, explicit, source, hidden))
    for parent, child in children:
        if definitions[parent] == [""]:
            mounts[child].extend(mounts[parent])
    candidates = defaultdict(list)
    bases = {}
    excluded = set()
    for router, method, url, explicit, source, hidden in routes:
        if len(definitions[router]) != 1 or definitions[router][0] is None:
            continue
        if router != "main.app" and not main_line:
            continue
        for prefix, line in mounts[router]:
            base = ("" if router == "main.app" else PREFIX) + prefix + definitions[router][0]
            path = base + url
            bases[method, path] = base
            if hidden:
                excluded.add((method, path))
            oid = explicit or re.sub(r"\W", "_", source["name"] + path) + "_" + method
            candidates[method, path].append((oid, dict(source, mount=line)))
    return candidates, bases, excluded


class ContractMap:
    def __init__(self, root, tracked):
        def read(path):
            if path not in tracked:
                return ""
            return local_path(root, path).read_text(encoding="utf-8-sig")

        schema = json.loads(read(SPEC), object_pairs_hook=unique_keys)
        self.operations = defaultdict(list)
        self.ids = Counter()
        self.templates = defaultdict(list)
        for path, item in schema["paths"].items():
            for method, op in item.items():
                if method in METHODS:
                    oid = op.get("operationId")
                    self.ids[oid] += 1
                    if "{" in path:
                        params = item.get("parameters", []) + op.get("parameters", [])
                        strings = {
                            v.get("name") for v in params if v.get("in") == "path"
                            and v.get("schema", {}).get("type") == "string"
                            and not (set(v["schema"]) - {"type", "title", "description"})
                        }
                        self.templates[method, len(path.split("/"))].append((path, strings))
                    self.operations[method, shape(path)].append((path, oid))
        self.generated = generated_operations(read(GENERATED))
        self.main_line = default_prefix(read(MAIN))
        self.client_prefix = "const apiBaseUrl = `${apiOrigin}/api/v1`" in read(RUNTIME)
        self.sources, self.bases, self.excluded = handlers(tracked, read, self.main_line)
        self.by_decorator = defaultdict(list)
        for (verb, full), targets in self.sources.items():
            for _, source in targets:
                self.by_decorator[verb, source["path"], source["decorator"]].append(full)
        self.api_barrel = (
            "frontend/src/api.ts" not in tracked
            and "export * from './client';" in read("frontend/src/api/index.ts")
        )

    def client_match(self, method, url):
        """Preserve strict path identity. Only a unique plain string slot can bind a literal."""
        op = self.match(method, url)
        if op["state"] != "unknown_operation":
            return op
        if self.sources.get((method, url)):
            return op  # A local unpublished route can shadow a published template.
        alternate = url[:-1] if url.endswith("/") else url + "/"
        neighbor = self.match(method, alternate)
        if neighbor["state"] == "source_matched":
            return {"state": "trailing_slash_mismatch", "canonical_path": neighbor["path"]}
        if "{" in url or not self.client_prefix or not url.startswith(PREFIX + "/"):
            return op
        parts = url.split("/")
        candidates = []
        for path, strings in self.templates.get((method, len(parts)), ()):
            segments = path.split("/")
            if all(x == v or (v and re.fullmatch(r"\{[A-Za-z_]\w*\}", x))
                   for x, v in zip(segments, parts)):
                candidates.append((path, strings, segments))
        if len(candidates) != 1:
            return op
        path, strings, segments = candidates[0]
        for x, v in zip(segments, parts):
            if x != v and (x[1:-1] not in strings or not re.fullmatch(r"[A-Za-z0-9_-]+", v)):
                return op
        canonical = self.match(method, path)
        if canonical["state"] == "source_matched":
            return dict(canonical, path_match="string_parameter")
        return op

    def indexed_operation(self, method, file, line):
        """Resolve the decorator using the actual mount, never its bare URL."""
        paths = self.by_decorator.get((method, file, line), ())
        if len(paths) == 1:
            return self.match(method, paths[0])
        return {"state": "unresolved_handler"}

    def mounted_shadow(self, op, pattern):
        """Identify a local parameter route that only fits the literal without its mount."""
        method, path = op["method"].lower(), op["path"]
        if not self.client_prefix or "{" in path or not path.startswith(PREFIX + "/"):
            return None
        relative = path[len(PREFIX) :]
        if not pattern.startswith("/") or "{" not in pattern:
            return None
        parts = pattern.split("/")
        literal = relative.split("/")
        if len(parts) != len(literal):
            return None
        for segment, value in zip(parts, literal):
            if segment != value and not (value and re.fullmatch(r"\{[A-Za-z_]\w*\}", segment)):
                return None

        # Do not infer a prefix by stripping a suffix from a URL. Use the AST mount.
        base = self.bases.get((method, path))
        if not base or not base.startswith(PREFIX + "/") or not op["handler"]["mount"]:
            return None
        if self.operations.get((method, shape(PREFIX + pattern))):
            return None  # A published competing template would need route-order evidence.
        other_path = base + pattern
        other = self.match(method, other_path)
        if (
            other["state"] != "source_matched"
            or other["path"] != other_path
            or self.bases.get((method, other_path)) != base
            or other["handler"]["mount"] != op["handler"]["mount"]
        ):
            return None
        return path[len(base) :], other["handler"]

    def match(self, method, template):
        matches = self.operations.get((method, shape(template)), [])
        if not matches:
            key = method, template
            if key in self.excluded and len(self.sources[key]) == 1:
                return {"state": "excluded_from_schema"}
            return {"state": "unknown_operation"}
        if len(matches) != 1:
            return {"state": "ambiguous_path"}
        path, oid = matches[0]
        if not oid or self.ids[oid] != 1:
            return {"state": "ambiguous_operation_id"}
        op = {"method": method.upper(), "path": path, "operationId": oid}
        if self.generated.get((method, path)) != [oid]:
            return dict(op, state="generated_contract_mismatch")
        targets = self.sources.get((method, path), [])
        if len(targets) != 1:
            return dict(
                op, state="ambiguous_handler" if targets else "unresolved_handler"
            )
        expected, handler = targets[0]
        if expected != oid:
            return dict(op, state="handler_contract_mismatch")
        return dict(op, state="source_matched", handler=handler)
