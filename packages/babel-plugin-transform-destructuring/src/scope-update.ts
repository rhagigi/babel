import { types as t } from "@babel/core";
import type { NodePath, Scope, Visitor } from "@babel/core";

// `convertVariableDeclaration` replaces a destructuring declaration with new
// statements. Crawling the scope afterwards walks every node in it, which
// costs O(declarations × nodes) for a function with many destructuring
// declarations. This module leaves the bindings as the crawl would, without
// walking the whole scope:
//
//  - the bindings of the scope that the old declaration declared are rebuilt
//    from the new declarations, and keep their uses from outside the
//    statement;
//  - every binding of the scope drops its uses under the old statement and
//    gains those under the new statements, in traversal order;
//  - bindings of outer scopes keep their uses under the old statement and gain
//    the new ones at the end, as the crawl leaves them; the next update of
//    their own scope puts them in order;
//  - the scope's bindings stay in the order the crawl registers them, and each
//    binding's reassignments in the order the crawl records them.
//
// The crawl also repairs binding state that other plugins leave behind and
// that later plugins in the same pass read. A scope where a binding has a
// declaration or a reassignment that the code no longer holds is crawled. The
// binding of a named function expression's own name and the reassignment of a
// `var` declared in a loop are reproduced. If the update throws, the scope is
// crawled.

type Binding = NonNullable<ReturnType<Scope["getBinding"]>>;

interface Uses {
  references: NodePath<t.Identifier | t.JSXIdentifier>[];
  constantViolations: NodePath[];
  assignments: NodePath<t.AssignmentExpression>[];
}

// The nodes under a statement, and the names of the identifiers among them.
interface Region {
  nodes: Set<t.Node>;
  names: Set<string>;
}

interface Inserter {
  reference: (path: NodePath) => void;
  violation: (path: NodePath) => void;
}

// Bindings of outer scopes whose uses may include some that are no longer in
// the code, or be out of order: an update or a crawl of a scope keeps the uses
// that bindings of outer scopes had under the code it replaced, and appends the
// new ones. The next update of the binding's own scope puts them as its crawl
// would.
const bindingsOutOfOrder = new WeakSet<Binding>();

// The new declarator of a `var` that a declaration in a block declared. As
// without a crawl of the function scope, the binding keeps the replaced
// declarator until the next update of the function scope, where the crawl
// would find the new one.
const pendingDeclarators = new WeakMap<Binding, [NodePath, t.Identifier]>();

// The names of a scope's bindings as the last update or crawl left them, in the
// order the crawl registers them.
const bindingOrders = new WeakMap<Scope, string[]>();

const NO_REGION: Region = { nodes: new Set(), names: new Set() };

// The references and constant violations that `Scope#crawl` collects, in the
// order it collects them.
const usesVisitor: Visitor<Uses> = {
  ReferencedIdentifier(path, state) {
    if (t.isTSQualifiedName(path.parent) && path.parent.right === path.node) {
      return;
    }
    if (path.parentPath.isTSImportEqualsDeclaration()) return;
    state.references.push(path);
  },
  ForXStatement(path, state) {
    const left = path.get("left");
    if (left.isPattern() || left.isIdentifier()) {
      state.constantViolations.push(path);
    }
  },
  AssignmentExpression(path, state) {
    state.assignments.push(path);
  },
  UpdateExpression(path, state) {
    state.constantViolations.push(path);
  },
  UnaryExpression(path, state) {
    if (path.node.operator === "delete") {
      state.constantViolations.push(path);
    }
  },
  TSTypeAnnotation(path) {
    path.skip();
  },
};

function collectUses(paths: NodePath[]): Uses {
  const uses: Uses = {
    references: [],
    constantViolations: [],
    assignments: [],
  };
  for (const path of paths) {
    path.traverse(usesVisitor, uses);
  }
  return uses;
}

function forEachViolatedBinding(
  path: NodePath,
  callback: (binding: Binding) => void,
) {
  for (const name of Object.keys(path.getAssignmentIdentifiers())) {
    const binding = path.scope.getBinding(name);
    if (binding) callback(binding);
  }
}

function collectRegion(node: t.Node): Region {
  const nodes = new Set<t.Node>();
  const names = new Set<string>();
  t.traverseFast(node, child => {
    nodes.add(child);
    if (t.isIdentifier(child) || t.isJSXIdentifier(child)) {
      names.add(child.name);
    }
  });
  return { nodes, names };
}

// Removes the paths `isStale` accepts from `list`, and returns the index of
// the first one removed, or -1.
function removeStale(list: NodePath[], isStale: (path: NodePath) => boolean) {
  let firstIndex = -1;
  let length = 0;
  for (const path of list) {
    if (!isStale(path)) {
      list[length++] = path;
    } else if (firstIndex === -1) {
      firstIndex = length;
    }
  }
  list.length = length;
  return firstIndex;
}

// Whether every node from `path` up to `root` is still held by its parent.
function isAttachedUnder(path: NodePath, root: NodePath) {
  for (let current = path; current !== root; current = current.parentPath!) {
    const { parentPath, node, key, listKey } = current;
    const parentNode = parentPath?.node;
    if (parentNode == null || node == null) return false;
    const container =
      listKey != null ? (parentNode as any)[listKey] : parentNode;
    if (container?.[key!] !== node) return false;
  }
  return true;
}

// Whether `path`, recorded as a reference to the binding `name`, still is one.
// The crawl also records an export declaration as a reference to the bindings
// it exports.
function isReferenceTo(path: NodePath, name: string) {
  const { node } = path;
  return (
    path.isExportDeclaration() ||
    ((t.isIdentifier(node) || t.isJSXIdentifier(node)) && node.name === name)
  );
}

// The position of `path` under `root` in the order traversal visits nodes, or
// null if `path` is no longer there.
function treePosition(path: NodePath, root: NodePath): number[] | null {
  const position = [];
  for (let current = path; current !== root; current = current.parentPath!) {
    const { parentPath, node, key, listKey } = current;
    const parentNode = parentPath?.node;
    if (parentNode == null || node == null) return null;
    const container =
      listKey != null ? (parentNode as any)[listKey] : parentNode;
    if (container?.[key!] !== node) return null;
    position.push(
      listKey != null ? (key as number) : -1,
      t.VISITOR_KEYS[parentNode.type].indexOf((listKey ?? key) as string),
    );
  }
  return position.reverse();
}

function comparePositions(a: number[], b: number[]) {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// The paths of `list` that are still under `root`, once each, in the order
// traversal visits them.
function inTreeOrder(list: NodePath[], root: NodePath) {
  const positioned = [];
  const seen = new Set<NodePath>();
  for (const path of list) {
    const position = seen.has(path) ? null : treePosition(path, root);
    seen.add(path);
    if (position) positioned.push({ path, position });
  }
  positioned.sort((a, b) => comparePositions(a.position, b.position));
  return positioned.map(({ path }) => path);
}

// Where a use under the replaced statement goes in a list kept in traversal
// order, when no removed use marks the place: before the first use after
// `statement`. Source offsets decide it when the old statement and every use
// have them. Nodes that a plugin created have none, and then their positions
// under `root` decide it.
function indexAfter(
  list: NodePath[],
  statementEnd: number | null | undefined,
  statement: NodePath,
  root: NodePath,
) {
  let index;
  if (statementEnd != null && list.every(path => path.node?.start != null)) {
    index = list.findIndex(path => path.node.start! > statementEnd);
  } else {
    const statementPosition = treePosition(statement, root);
    if (statementPosition == null) return list.length;
    index = list.findIndex(path => {
      const position = treePosition(path, root);
      return (
        position != null && comparePositions(position, statementPosition) > 0
      );
    });
  }
  return index === -1 ? list.length : index;
}

// Returns a function that inserts paths in `list` one after the other,
// starting at `index`. A path that a nested scope's own crawl already added
// later in the list moves to its place.
function makeInserter(list: NodePath[], index: number) {
  return (path: NodePath) => {
    const existing = list.indexOf(path);
    if (existing !== -1) {
      if (existing < index) return;
      list.splice(existing, 1);
    }
    list.splice(index++, 0, path);
  };
}

// Whether a binding declared at `path` is reassigned on each iteration of a
// loop, as `Binding`'s constructor decides it for `var` and functions.
function isInitInLoop(path: NodePath) {
  const isFunctionDeclarationOrHasInit =
    !path.isVariableDeclarator() || path.node.init;
  for (
    let { parentPath, key } = path;
    parentPath;
    { parentPath, key } = parentPath
  ) {
    if (parentPath.isFunctionParent()) return false;
    if (
      (key === "left" && parentPath.isForXStatement()) ||
      (isFunctionDeclarationOrHasInit && key === "body" && parentPath.isLoop())
    ) {
      return true;
    }
  }
  return false;
}

// Whether `binding` is constant, as `Binding` decides it. Imports are live
// bindings, except namespace and source phase imports.
function isConstant(binding: Binding) {
  if (binding.constantViolations.length > 0) return false;
  const { kind, path } = binding;
  return (
    kind !== "module" ||
    path.isImportNamespaceSpecifier() ||
    (path.parent as t.ImportDeclaration).phase === "source"
  );
}

// Whether a reassignment recorded for a binding declares it again, as the
// crawl records a redeclaration, or the own name of a function or class
// expression that has a parameter of the same name.
function isDeclaring(path: NodePath) {
  return (
    path.isDeclaration() ||
    path.isVariableDeclarator() ||
    path.isFunctionExpression() ||
    path.isClassExpression()
  );
}

// `Scope#crawl` registers the name of a function or class expression as a
// `local` binding of its scope, right after the parameters, so that a
// declaration of the same name in it reassigns that binding. A parameter of
// the same name keeps its binding, which the name reassigns. A name given
// after the scope's last crawl (`ensureFunctionName`) may have no binding, or
// be registered elsewhere. Registers it as the crawl would. Returns the name
// if it is now a `local` binding that needs its place after the parameters.
function registerOwnName(scope: Scope): string | null {
  const { path } = scope;
  if (!path.isFunctionExpression() && !path.isClassExpression()) return null;
  const { id } = path.node;
  if (!id) return null;
  const existing = scope.getOwnBinding(id.name);
  if (existing?.kind === "local" && existing.identifier === id) return null;
  if (existing?.kind === "param") {
    if (!existing.constantViolations.includes(path)) {
      existing.constantViolations.unshift(path);
      existing.constant = false;
    }
    return null;
  }
  if (existing) delete scope.bindings[id.name];
  scope.registerBinding(
    "local",
    path.get("id") as NodePath<t.Identifier>,
    path,
  );
  if (existing) {
    const local = scope.getOwnBinding(id.name)!;
    // The existing binding can be the own name itself, which block scoping
    // gives the kind `var` when a declaration in the function reassigns it.
    for (const violation of [existing.path, ...existing.constantViolations]) {
      if (violation !== path) local.reassign(violation);
    }
    for (const reference of existing.referencePaths) {
      local.reference(reference);
    }
  }
  return id.name;
}

// Puts `name` right after the parameters among the bindings of `scope`.
function moveAfterParams(scope: Scope, name: string) {
  const { bindings } = scope;
  scope.bindings = Object.create(null);
  for (const key of Object.keys(bindings)) {
    if (bindings[key].kind === "param") scope.bindings[key] = bindings[key];
  }
  scope.bindings[name] = bindings[name];
  Object.assign(scope.bindings, bindings);
}

// Puts the bindings of `scope` in the order its crawl registers them: the
// parameters, the function or class expression's own name, then each binding
// where traversal meets its declaration.
function putBindingsInOrder(scope: Scope) {
  const root = scope.path;
  const entries = Object.keys(scope.bindings).map((name, index) => {
    const binding = scope.bindings[name];
    return {
      name,
      binding,
      rank: binding.kind === "param" ? 0 : binding.kind === "local" ? 1 : 2,
      position: treePosition(binding.path, root) ?? [Infinity],
      index,
    };
  });
  entries.sort(
    (a, b) =>
      a.rank - b.rank ||
      comparePositions(a.position, b.position) ||
      a.index - b.index,
  );
  scope.bindings = Object.create(null);
  for (const { name, binding } of entries) scope.bindings[name] = binding;
}

// The reassignments of a binding declared at `declaration` in the order its
// scope's crawl records them: the one that its own declaration in a loop makes,
// declarations, then assignments, then other reassignments, each in traversal
// order.
function violationsInOrder(binding: Binding, declaration: NodePath) {
  const violations = binding.constantViolations;
  const group = (path: NodePath) =>
    isDeclaring(path) ? 0 : path.isAssignmentExpression() ? 1 : 2;
  const others = inTreeOrder(
    violations.filter(path => path !== declaration),
    binding.scope.path,
  ).sort((a, b) => group(a) - group(b));
  return violations.includes(declaration) ? [declaration, ...others] : others;
}

function replaceAll(list: NodePath[], paths: NodePath[]) {
  list.length = 0;
  list.push(...paths);
}

// Recomputes the counts that `Binding` keeps from its uses.
function updateCounts(binding: Binding) {
  binding.references = binding.referencePaths.length;
  binding.referenced = binding.references > 0;
  binding.constant = isConstant(binding);
}

function recordBindingOrder(scope: Scope) {
  const names = Object.keys(scope.bindings);
  if (names.length > 1) {
    bindingOrders.set(scope, names);
  } else {
    bindingOrders.delete(scope);
  }
}

const STALE = "stale";

interface Inspection {
  // Whether another plugin added, renamed or moved a binding since the update
  // or crawl that left the recorded order.
  changed: boolean;
  // The names of the bindings, in order.
  keys: string[];
  // Changes to the bindings, made once the declaration is replaced.
  deferred: (() => void)[];
}

// Returns `STALE` when a binding of `scope` has a declaration, a recorded
// reassignment or a recorded reference that the code no longer holds, or when
// a declaration in the scope has no binding; the crawl rebuilds those from the
// code. Other plugins leave them behind when they rewrite code without
// updating the bindings: logical assignments replace `x &&= y` with
// `x && (x = y)`, optional chaining and JSX replace the nodes that hold
// references, the classes plugin replaces `class K {}` with `var K = …` in
// place, and block scoping moves a loop body into a function that a new `var`
// declares.
//
// Until the declaration is replaced, the plugin reads the bindings as they
// are. Then each binding takes its pending declarator, the bindings whose uses
// are out of order get them in the order the crawl records them, computed now
// while the uses under the old statement are still there, and a `let` or
// `const` that block scoping has since turned into a `var` in a loop counts as
// reassigned by its own declaration, as when the crawl creates it again.
function inspectBindings(scope: Scope): Inspection | typeof STALE {
  const root = scope.path;
  const order = bindingOrders.get(scope);
  let changed = order == null;
  const keys = Object.keys(scope.bindings);
  const deferred: (() => void)[] = [];
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i];
    if (!changed && order![i] !== name) changed = true;
    const binding = scope.bindings[name];
    const pending = pendingDeclarators.get(binding);
    const declaration = pending?.[0] ?? binding.path;
    if (
      declaration.isVariableDeclaration() ||
      !isAttachedUnder(declaration, root) ||
      (declaration.isVariableDeclarator() &&
        registeringScope(declaration) !== scope)
    ) {
      return STALE;
    }
    for (const violation of binding.constantViolations) {
      if (violation === declaration) continue;
      const names = isDeclaring(violation)
        ? violation.getBindingIdentifiers()
        : violation.getAssignmentIdentifiers();
      if (!Object.hasOwn(names, name) || !isAttachedUnder(violation, root)) {
        return STALE;
      }
    }
    for (const reference of binding.referencePaths) {
      if (
        !isReferenceTo(reference, name) ||
        !isAttachedUnder(reference, root)
      ) {
        return STALE;
      }
    }

    if (pending) {
      deferred.push(() => {
        pendingDeclarators.delete(binding);
        [binding.path, binding.identifier] = pending;
      });
    }
    if (bindingsOutOfOrder.has(binding)) {
      const references = inTreeOrder(binding.referencePaths, root);
      const violations = violationsInOrder(binding, declaration);
      deferred.push(() => {
        bindingsOutOfOrder.delete(binding);
        replaceAll(binding.referencePaths, references);
        replaceAll(binding.constantViolations, violations);
        updateCounts(binding);
      });
    }
    if (
      (binding.kind === "var" || binding.kind === "hoisted") &&
      !binding.constantViolations.includes(declaration) &&
      isInitInLoop(declaration)
    ) {
      deferred.push(() => {
        binding.constantViolations.unshift(binding.path);
        binding.constant = false;
      });
    }
  }
  if (hasUnregisteredDeclaration(scope)) return STALE;
  // Any order of fewer than two bindings is the crawl's.
  if (keys.length < 2) changed = false;
  else if (!changed && keys.length !== order!.length) changed = true;
  return { changed, keys, deferred };
}

// The scope where the crawl registers the binding of a variable declarator:
// the function scope for a `var`, the enclosing block for a `let` or `const`.
// `Scope#push` registers a `var` in the scope it is called on.
function registeringScope(declaration: NodePath<t.VariableDeclarator>) {
  const statement = declaration.parentPath;
  let { scope } = statement;
  if (statement.node.kind === "var") {
    return scope.getFunctionParent() ?? scope.getProgramParent();
  }
  if (scope.path === statement) scope = scope.parent!;
  return scope.getBlockParent();
}

// Whether a declaration that the crawl registers in `scope` has no binding
// there: a `var` anywhere in a function's body outside nested functions, or a
// `let`, `const`, `using`, class or function declaration directly in the
// scope. Only statements are visited.
function hasUnregisteredDeclaration(scope: Scope) {
  const { node } = scope.path;
  let body: t.Statement[];
  if (t.isFunction(node)) {
    if (!t.isBlockStatement(node.body)) return false;
    body = node.body.body;
  } else if (t.isCatchClause(node)) {
    body = node.body.body;
  } else if (t.isSwitchStatement(node)) {
    body = node.cases.flatMap(switchCase => switchCase.consequent);
  } else if (t.isBlockStatement(node) || t.isStaticBlock(node)) {
    body = node.body;
  } else {
    return false;
  }
  const isFunctionScope = scope.path.isFunctionParent();
  const { bindings } = scope;
  const isUnbound = (id: t.Node | null | undefined): boolean => {
    switch (id?.type) {
      case "Identifier":
        return !(id.name in bindings);
      case "ArrayPattern":
        return id.elements.some(isUnbound);
      case "ObjectPattern":
        return id.properties.some(property =>
          isUnbound(
            property.type === "RestElement" ? property : property.value,
          ),
        );
      case "RestElement":
        return isUnbound(id.argument);
      case "AssignmentPattern":
        return isUnbound(id.left);
      default:
        return false;
    }
  };
  const hasUnboundVar = (statement: t.Node | null | undefined): boolean => {
    if (statement == null) return false;
    switch (statement.type) {
      case "VariableDeclaration":
        return (
          statement.kind === "var" &&
          statement.declarations.some(declarator => isUnbound(declarator.id))
        );
      case "BlockStatement":
        return statement.body.some(hasUnboundVar);
      case "IfStatement":
        return (
          hasUnboundVar(statement.consequent) ||
          hasUnboundVar(statement.alternate)
        );
      case "ForStatement":
        return hasUnboundVar(statement.init) || hasUnboundVar(statement.body);
      case "ForInStatement":
      case "ForOfStatement":
        return hasUnboundVar(statement.left) || hasUnboundVar(statement.body);
      case "WhileStatement":
      case "DoWhileStatement":
      case "LabeledStatement":
      case "WithStatement":
        return hasUnboundVar(statement.body);
      case "TryStatement":
        return (
          hasUnboundVar(statement.block) ||
          hasUnboundVar(statement.handler?.body) ||
          hasUnboundVar(statement.finalizer)
        );
      case "SwitchStatement":
        return statement.cases.some(switchCase =>
          switchCase.consequent.some(hasUnboundVar),
        );
      default:
        return false;
    }
  };
  for (const statement of body) {
    if (
      t.isVariableDeclaration(statement) &&
      statement.kind !== "var" &&
      statement.declarations.some(declarator => isUnbound(declarator.id))
    ) {
      return true;
    }
    if (
      (t.isFunctionDeclaration(statement) ||
        (t.isClassDeclaration(statement) && !statement.declare)) &&
      statement.id &&
      !(statement.id.name in bindings)
    ) {
      return true;
    }
    if (isFunctionScope && hasUnboundVar(statement)) return true;
  }
  return false;
}

function updateScope(
  scope: Scope,
  oldNode: t.VariableDeclaration,
  oldDeclarators: Set<NodePath>,
  old: Region,
  newPaths: NodePath[],
  { changed: bindingsChanged, keys }: Inspection,
) {
  const statementEnd = oldNode.end;
  const programScope = scope.getProgramParent();
  const varScope = scope.getFunctionParent() ?? programScope;
  const declaredNames = Object.keys(t.getBindingIdentifiers(oldNode));
  const isOldDeclarator = (path: NodePath) => oldDeclarators.has(path);
  const isOuter = (binding: Binding) => {
    for (let outer = scope.parent; outer; outer = outer.parent) {
      if (outer === binding.scope) return true;
    }
    return false;
  };
  const indexAfterStatement = (list: NodePath[], binding: Binding) =>
    indexAfter(list, statementEnd, newPaths[0], binding.scope.path);

  // The bindings of `scope` that the old statement declared are rebuilt from
  // the new declarations.
  const rebuilt = new Map<Binding, string>();
  const rebuiltNames = new Set<string>();
  for (const name of declaredNames) {
    const binding = scope.getOwnBinding(name);
    if (binding && isOldDeclarator(binding.path)) {
      rebuilt.set(binding, name);
      rebuiltNames.add(name);
      delete scope.bindings[name];
    }
  }
  const ownName = registerOwnName(scope);
  // The bindings that the new declarations add to `scope`, in order.
  const added: string[] = [];
  for (const path of newPaths) {
    if (!path.isVariableDeclaration()) continue;
    const owner = path.isBlockScoped() ? scope : varScope;
    if (owner === scope) {
      for (const declarator of path.node.declarations) {
        const { id } = declarator;
        for (const name of t.isIdentifier(id)
          ? [id.name]
          : Object.keys(t.getBindingIdentifiers(id))) {
          if (!(name in scope.bindings) && !added.includes(name)) {
            added.push(name);
          }
        }
      }
    }
    owner.registerDeclaration(path);
  }

  // A `var` of the function scope that the old statement declared keeps its
  // binding, which takes the new declarator at the next update of the
  // function scope.
  let newDeclarators: [NodePath, Record<string, t.Identifier>][] | null = null;
  for (const name of declaredNames) {
    const binding = varScope === scope ? null : varScope.getOwnBinding(name);
    if (!binding || !isOldDeclarator(binding.path)) continue;
    if (!newDeclarators) {
      newDeclarators = [];
      for (const path of newPaths) {
        if (!path.isVariableDeclaration()) continue;
        for (const declarator of path.get("declarations")) {
          newDeclarators.push([declarator, declarator.getBindingIdentifiers()]);
        }
      }
    }
    for (const [declarator, ids] of newDeclarators) {
      if (Object.hasOwn(ids, name)) {
        pendingDeclarators.set(binding, [declarator, ids[name]]);
        break;
      }
    }
    bindingsOutOfOrder.add(binding);
  }

  // The crawl registers bindings in the order traversal meets their
  // declarations. Bindings that another plugin added, renamed or moved, and
  // new bindings of `scope` when the old statement declared none of them, go
  // there.
  let needsOrder = bindingsChanged;
  if (rebuilt.size === 0 && !needsOrder) {
    for (const path of newPaths) {
      if (
        !path.isVariableDeclaration() ||
        (!path.isBlockScoped() && varScope !== scope)
      ) {
        continue;
      }
      for (const declarator of path.get("declarations")) {
        for (const name of Object.keys(declarator.getBindingIdentifiers())) {
          if (scope.bindings[name]?.path === declarator) needsOrder = true;
        }
      }
    }
  }
  // The names of the bindings in order, when known without listing them.
  let order: string[] | null = null;
  if (needsOrder) {
    putBindingsInOrder(scope);
  } else if (rebuilt.size > 0) {
    // The new bindings take the place of the first rebuilt one.
    const { bindings } = scope;
    const next = Object.create(null);
    order = [];
    let placed = false;
    for (const name of keys) {
      if (rebuiltNames.has(name)) {
        if (placed) continue;
        placed = true;
        for (const addedName of added) {
          next[addedName] = bindings[addedName];
          order.push(addedName);
        }
      } else if (name in bindings) {
        next[name] = bindings[name];
        order.push(name);
      }
    }
    // A function or class expression's own name that `registerOwnName` added.
    if (ownName != null && !next[ownName]) next[ownName] = bindings[ownName];
    scope.bindings = next;
  } else {
    order = [...keys, ...added];
  }

  // A binding of `scope` drops its uses under the old statement, and its uses
  // under the new statements go where those were. A binding of an outer scope
  // gains its uses under the new statements at the end. Bindings of scopes in
  // the new statements come from those scopes' own crawls.
  const inserters = new Map<Binding, Inserter>();
  const outerBindings = new Set<Binding>();
  const insertersFor = (binding: Binding) => {
    let entry = inserters.get(binding);
    if (entry) return entry;
    if (isOuter(binding)) {
      bindingsOutOfOrder.add(binding);
      outerBindings.add(binding);
      entry = {
        reference: path => binding.reference(path),
        violation: path => binding.reassign(path),
      };
    } else {
      const isOwn = binding.scope === scope;
      const referenceIndex = isOwn
        ? removeStale(binding.referencePaths, path => old.nodes.has(path.node))
        : -1;
      const violationIndex = isOwn
        ? removeStale(
            binding.constantViolations,
            path => isOldDeclarator(path) || old.nodes.has(path.node),
          )
        : -1;
      entry = {
        reference: makeInserter(
          binding.referencePaths,
          referenceIndex === -1
            ? indexAfterStatement(binding.referencePaths, binding)
            : referenceIndex,
        ),
        violation: makeInserter(
          binding.constantViolations,
          violationIndex === -1
            ? indexAfterStatement(binding.constantViolations, binding)
            : violationIndex,
        ),
      };
    }
    inserters.set(binding, entry);
    return entry;
  };
  // A rebuilt binding keeps the uses of the old one from outside the
  // statement.
  for (const [oldBinding, name] of rebuilt) {
    const binding = scope.getBinding(name);
    if (!binding || binding === oldBinding) continue;
    for (const path of oldBinding.referencePaths) {
      if (!old.nodes.has(path.node)) binding.referencePaths.push(path);
    }
    for (const path of oldBinding.constantViolations) {
      if (!isOldDeclarator(path) && !old.nodes.has(path.node)) {
        binding.constantViolations.push(path);
      }
    }
    inserters.set(binding, {
      reference: makeInserter(
        binding.referencePaths,
        indexAfterStatement(binding.referencePaths, binding),
      ),
      violation: makeInserter(
        binding.constantViolations,
        indexAfterStatement(binding.constantViolations, binding),
      ),
    });
  }
  for (const name of old.names) {
    const binding = scope.getBinding(name);
    if (binding) insertersFor(binding);
  }
  // A name that the old statement redeclared keeps its earlier binding, which
  // no longer has the old declarator as a reassignment.
  for (const name of declaredNames) {
    const binding = scope.getBinding(name);
    if (binding) insertersFor(binding);
  }

  const { references, constantViolations, assignments } = collectUses(newPaths);
  for (const path of assignments) {
    const ids = path.getAssignmentIdentifiers();
    for (const name of Object.keys(ids)) {
      if (!path.scope.getBinding(name)) programScope.addGlobal(ids[name]);
    }
    forEachViolatedBinding(path, binding =>
      insertersFor(binding).violation(path),
    );
  }
  for (const path of references) {
    const binding = path.scope.getBinding(path.node.name);
    if (binding) {
      insertersFor(binding).reference(path);
    } else {
      programScope.addGlobal(path.node);
    }
  }
  for (const path of constantViolations) {
    forEachViolatedBinding(path, binding =>
      insertersFor(binding).violation(path),
    );
  }

  // `Binding#reference` and `Binding#reassign` keep the counts of outer
  // bindings, as the crawl leaves them.
  for (const binding of inserters.keys()) {
    if (outerBindings.has(binding)) continue;
    if (binding.scope === scope && binding.constantViolations.length > 1) {
      replaceAll(
        binding.constantViolations,
        violationsInOrder(binding, binding.path),
      );
    }
    updateCounts(binding);
  }
  if (ownName != null) {
    if (!needsOrder) moveAfterParams(scope, ownName);
    order = null;
  }
  scope.data = Object.create(null);
  order ??= Object.keys(scope.bindings);
  if (order.length > 1) {
    bindingOrders.set(scope, order);
  } else {
    bindingOrders.delete(scope);
  }
}

/**
 * Crawls `scope`, and marks the bindings of outer scopes that the crawl may
 * have given uses: those named under `node`, the code that changed since the
 * scope's last update or crawl.
 */
export function crawl(scope: Scope, node: t.Node = scope.path.node) {
  const outer = scope.parent;
  const names = outer ? collectRegion(node).names : null;
  scope.crawl();
  // A program is always crawled, so its order is never compared.
  if (!outer) return;
  recordBindingOrder(scope);
  for (const name of names!) {
    const binding = outer.getBinding(name);
    if (binding) bindingsOutOfOrder.add(binding);
  }
}

function prepareUpdate(path: NodePath<t.VariableDeclaration>): () => void {
  const { scope, container, key } = path;
  if (
    !Array.isArray(container) ||
    typeof key !== "number" ||
    scope.path.isProgram()
  ) {
    return () => crawl(scope);
  }
  const inspection = inspectBindings(scope);
  if (inspection === STALE) return () => crawl(scope);
  const oldNode = path.node;
  const oldLength = container.length;
  const nextNode = container[key + 1];
  const oldDeclarators = new Set<NodePath>(path.get("declarations"));
  // Only the bindings of `scope` drop the uses under the old statement.
  const old = inspection.keys.length > 0 ? collectRegion(oldNode) : NO_REGION;

  return () => {
    const count = container.length - oldLength + 1;
    const newPaths: NodePath[] = [];
    for (let i = 0; i < count; i++) {
      newPaths.push(path.getSibling(key + i) as NodePath);
    }
    if (
      count < 1 ||
      container[key + count] !== nextNode ||
      newPaths.some(newPath => newPath.node === oldNode)
    ) {
      crawl(scope);
      return;
    }
    try {
      for (const change of inspection.deferred) change();
      updateScope(scope, oldNode, oldDeclarators, old, newPaths, inspection);
    } catch {
      // Until it throws, the update has changed the bindings of `scope`, which
      // the crawl rebuilds, and the uses of outer bindings and the
      // declarations of the function scope, which the crawl registers again
      // without duplicating what a binding already holds.
      crawl(scope);
    }
  };
}

/**
 * Records what is needed to update the scope of `path`, a destructuring
 * declaration, after it is replaced. The returned function updates the scope,
 * or crawls it when the update does not apply: in a program (whose crawl also
 * resets the generated uids), outside of a statement list, when a binding of
 * the scope has a declaration or reassignment that the code no longer holds,
 * or when the replacement is not a list of new statements in place of the old
 * one.
 */
export function prepareScopeUpdate(
  path: NodePath<t.VariableDeclaration>,
): () => void {
  const { scope } = path;
  try {
    return prepareUpdate(path);
  } catch {
    return () => crawl(scope);
  }
}
