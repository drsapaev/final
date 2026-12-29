// Parse code only. Do not evaluate application modules, tsconfig files or URL expressions.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('../tools/codegraph/node_modules/typescript');
if (ts.version !== '6.0.3') throw new Error();
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const verbs = /^(get|post|put|delete|patch|head|options)$/;
const clientModule = 'frontend/src/api/client';
const apiRoot = '/api/v1';

function field(obj, key) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return;
  const props = obj.properties;
  if (props.some(p => !ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name))) return;
  const found = props.filter(p => p.name.text === key);
  if (found.length === 1) return found[0].initializer;
}

function analyze(src, file, checker) {
  const decl = id => checker.getSymbolAtLocation(id)?.valueDeclaration
    ?? checker.getSymbolAtLocation(id)?.declarations?.[0];
  const target = spec => (spec.startsWith('@/') ? 'frontend/src/' + spec.slice(2)
    : path.posix.normalize(path.posix.join(path.posix.dirname(file), spec))).replace(/\.ts$/, '');
  const bindings = new Map();
  function bind(id, kind) {
    const d = decl(id);
    if (d) bindings.set(d, kind);
  }
  for (const stmt of src.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly) continue;
    const mod = stmt.moduleSpecifier.text;
    const resolved = target(mod);
    const direct = resolved === clientModule;
    const barrel = input.apiBarrel && ['frontend/src/api', 'frontend/src/api/index'].includes(resolved);
    const clause = stmt.importClause;
    if (clause.name && direct) bind(clause.name, 'client');
    if (clause.name && mod === 'axios') bind(clause.name, 'axios');
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const item of clause.namedBindings.elements) {
      if (item.isTypeOnly) continue;
      const name = (item.propertyName ?? item.name).text;
      if ((direct || barrel) && (['api', 'apiClient'].includes(name) || direct && name === 'default')) {
        bind(item.name, 'client');
      }
      if (resolved === 'frontend/src/api/runtime' && name === 'getApiBaseUrl') bind(item.name, 'getBase');
    }
  }

  function immutable(id) {
    if (!id || !ts.isIdentifier(id)) return;
    const d = decl(id);
    if (d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name)
      && d.parent.flags & ts.NodeFlags.Const && ts.isSourceFile(d.parent.parent.parent)) return d.initializer;
  }
  function apiBase(expr) {
    const init = expr && ts.isIdentifier(expr) ? immutable(expr) : expr;
    return init && ts.isCallExpression(init) && ts.isIdentifier(init.expression)
      && bindings.get(decl(init.expression)) === 'getBase' && !init.arguments.length;
  }
  function receiver(id) {
    const kind = bindings.get(decl(id));
    if (kind) return kind;
    const init = immutable(id);
    if (init && ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)
      && init.expression.name.text === 'create' && bindings.get(decl(init.expression.expression)) === 'axios'
      && apiBase(field(init.arguments[0], 'baseURL'))) return 'client';
  }
  function importCallback(node) {
    if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'then') return;
    const load = node.expression.expression;
    const arrow = node.arguments[0];
    if (!ts.isCallExpression(load) || load.expression.kind !== ts.SyntaxKind.ImportKeyword
      || !load.arguments[0] || !ts.isStringLiteral(load.arguments[0])
      || target(load.arguments[0].text) !== clientModule || !arrow || !ts.isArrowFunction(arrow)) return;
    const param = arrow.parameters[0]?.name;
    if (!param || !ts.isObjectBindingPattern(param)) return;
    for (const elem of param.elements) {
      if (ts.isIdentifier(elem.name) && !elem.initializer && !elem.dotDotDotToken
        && ['api', 'apiClient'].includes((elem.propertyName ?? elem.name).text)) bind(elem.name, 'client');
    }
  }
  function scalar(expr) {
    if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) return true;
    return ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && !decl(expr.expression)
      && ['Number', 'String', 'encodeURIComponent'].includes(expr.expression.text)
      && expr.arguments.length === 1;
  }
  function prefix(expr) {
    if (apiBase(expr)) return apiRoot;
    const init = immutable(expr);
    if (init && ts.isStringLiteralLike(init) && init.text.startsWith('/') && !init.text.includes('?')) {
      return init.text;
    }
    // A single, non-recursive return expression parameterized by whole path segments.
    if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) return;
    const fn = decl(expr.expression);
    if (!fn || !ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent)
      || fn.asteriskToken || fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)
      || fn.body?.statements.length !== 1 || !ts.isReturnStatement(fn.body.statements[0])
      || fn.parameters.length !== expr.arguments.length || !expr.arguments.every(scalar)
      || !fn.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken)) return;
    const ret = fn.body.statements[0].expression;
    if (!ret || !ts.isTemplateExpression(ret) || !ret.head.text.startsWith('/')) return;
    return template(ret, new Set(fn.parameters));
  }
  function template(arg, params) {
    if (!arg) return;
    if (ts.isStringLiteralLike(arg)) return arg.text.split('?')[0];
    if (!ts.isTemplateExpression(arg)) return;
    let text = arg.head.text;
    for (const span of arg.templateSpans) {
      if (text.includes('?')) break;
      const tail = span.literal.text;
      const expr = span.expression;
      if (!/^(?:[/?]|$)/.test(tail)) return;
      if (text === '' && !params) {
        const start = prefix(expr);
        if (!start) return;
        text = start + tail;
      } else {
        if (!text.endsWith('/')) return;
        if (params ? !params.has(decl(expr)) : !scalar(expr)) return;
        text += '{}' + tail;
      }
    }
    return text.split('?')[0];
  }
  function callAt(node) {
    const fn = node.expression;
    let [arg, config] = node.arguments;
    let method, kind;
    if (ts.isIdentifier(fn) && fn.text === 'fetch' && !decl(fn)) {
      kind = 'fetch';
      const option = field(config, 'method');
      if (config && (!ts.isObjectLiteralExpression(config) || config.properties.some(p =>
        ts.isSpreadAssignment(p) || p.name && ts.isComputedPropertyName(p.name)
        || (p.name?.text === 'method' && !option)))) return;
      if (option && !ts.isStringLiteralLike(option)) return;
      method = option?.text.toLowerCase() ?? 'get';
    } else if (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression)) {
      kind = receiver(fn.expression);
      if (!['client', 'axios'].includes(kind)) return;
      method = fn.name.text;
      if (method === 'request') {
        const verb = field(arg, 'method');
        if (!verb || !ts.isStringLiteralLike(verb) || field(arg, 'baseURL')) return;
        method = verb.text.toLowerCase();
        arg = field(arg, 'url');
      }
    } else return;
    if (!verbs.test(method)) return;
    const part = template(arg);
    const valid = part?.startsWith('/') && !part.includes('//') && !part.includes('#') && !part.includes('..');
    let url = null;
    if (valid && kind === 'client' && !part.startsWith(apiRoot + '/')) url = apiRoot + part;
    if (valid && kind !== 'client' && part.startsWith(apiRoot + '/')) url = part;
    const line = src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1;
    const result = { path: file, line, method, url };
    if (url && kind === 'client' && ts.isTemplateExpression(arg) && !arg.head.text) result.derivedPrefix = true;
    if (!url && kind !== 'client') {
      const head = arg && ts.isTemplateExpression(arg) ? arg.head.text : part;
      result.reason = head?.startsWith('/') && !head.startsWith(apiRoot + '/')
        ? 'outside_api_prefix' : 'unverified_client_prefix';
    }
    return result;
  }
  const calls = [];
  const counts = new Map();
  function visit(node) {
    if (ts.isCallExpression(node)) {
      importCallback(node);
      const call = callAt(node);
      if (call) {
        calls.push(call);
        counts.set(call.line, (counts.get(call.line) ?? 0) + 1);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  return calls.filter(call => {
    if (counts.get(call.line) > 1) call.ambiguousLine = true;
    if (input.line) return input.line === call.line;
    if (input.all) return true;
    if (call.method !== input.method || !call.url) return false;
    if (call.url === input.shape) return true;
    if (!input.shape?.includes('{}') || call.url.includes('{')) return false;
    const segments = input.shape.split('/');
    const parts = call.url.split('/');
    return parts.length === segments.length && segments.every((s,i) => s === '{}' || s === parts[i]);
  });
}

const matches = [];
let skipped = 0;
for (const file of input.files) {
  if (!/^frontend\/src\/.+\.tsx?$/.test(file) || file.includes('..') || file.includes('\\')) throw new Error();
  if (fs.realpathSync(file) !== path.resolve(file)) throw new Error();
  const raw = fs.readFileSync(file, 'utf8');
  if (!/(client|fetch|axios|from\s+['"][^'"]*\/api(?:\/index)?['"])/.test(raw)) continue;
  const src = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
  if (src.parseDiagnostics.length) {
    skipped++;
    continue;
  }
  const options = { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = requested => requested === file ? src : undefined;
  host.fileExists = requested => requested === file;
  host.readFile = requested => requested === file ? raw : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  matches.push(...analyze(src, file, checker));
}
process.stdout.write(JSON.stringify({ matches, skipped }));
