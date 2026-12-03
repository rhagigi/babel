import { types as t } from "@babel/core";
import type { NodePath, Scope, Visitor } from "@babel/core";

// `convertVariableDeclaration` replaces a destructuring declaration with new
// statements. Crawling the scope afterwards walks every node in it, which
// costs O(declarations × nodes) for a function with many destructuring
// declarations. Instead, when the bindings of the scope are what a crawl
// would register, update what the replacement changes, as the crawl would:
//
//  - the bindings of the scope that the old declaration declared are
//    registered again from the new declarations, keep their place among the
//    scope's bindings, and keep their uses from outside the statement;
//  - every binding of the scope drops the uses inside the old statement, and
//    gains those inside the new statements, in traversal order;
//  - bindings of outer scopes gain the uses inside the new statements.

type Binding = NonNullable<ReturnType<Scope["getBinding"]>>;

interface Uses {
  references: NodePath<t.Identifier | t.JSXIdentifier>[];
  constantViolations: NodePath[];
  assignments: NodePath<t.AssignmentExpression>[];
}

interface UsesOfBinding {
  references: Set<NodePath>;
  constantViolations: Set<NodePath>;
}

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

function collectUsesByBinding(path: NodePath) {
  const { references, constantViolations, assignments } = collectUses([path]);
  const usesByBinding = new Map<Binding, UsesOfBinding>();
  const usesOf = (binding: Binding) => {
    let uses = usesByBinding.get(binding);
    if (!uses) {
      uses = { references: new Set(), constantViolations: new Set() };
      usesByBinding.set(binding, uses);
    }
    return uses;
  };
  for (const reference of references) {
    const binding = reference.scope.getBinding(reference.node.name);
    if (binding) usesOf(binding).references.add(reference);
  }
  for (const violation of [...assignments, ...constantViolations]) {
    forEachViolatedBinding(violation, binding => {
      usesOf(binding).constantViolations.add(violation);
    });
  }
  return usesByBinding;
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

// Whether a traversal visits `a` before `b`. A path is visited before its
// descendants.
function isBefore(a: NodePath, b: NodePath) {
  // The ancestors of `a`, each with its child that leads to `a`.
  const childTowardsA = new Map<NodePath, NodePath | null>([[a, null]]);
  for (let child = a; child.parentPath; child = child.parentPath) {
    childTowardsA.set(child.parentPath, child);
  }
  if (childTowardsA.has(b)) return false;
  for (let child = b; child.parentPath; child = child.parentPath) {
    const parent = child.parentPath;
    const otherChild = childTowardsA.get(parent);
    if (otherChild === undefined) continue;
    if (otherChild === null) return true;
    if (otherChild.listKey && otherChild.listKey === child.listKey) {
      return (otherChild.key as number) < (child.key as number);
    }
    const keys = t.VISITOR_KEYS[parent.node.type];
    return (
      keys.indexOf((otherChild.listKey ?? otherChild.key) as string) <
      keys.indexOf((child.listKey ?? child.key) as string)
    );
  }
  return false;
}

// The index of the first path in `list`, which is in traversal order, that is
// not visited before `path`.
function traversalIndex(list: NodePath[], path: NodePath) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (isBefore(list[middle], path)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

// The crawl records the reassignments of a binding in this order: its own
// declaration when it is in a loop, redeclarations, assignments, and then
// updates, `delete` and `for…in`/`for…of` heads; each group in traversal
// order.
function violationGroup(path: NodePath, binding: Binding) {
  if (path === binding.path) return 0;
  if (path.isAssignmentExpression()) return 2;
  if (
    path.isUpdateExpression() ||
    path.isUnaryExpression() ||
    path.isForXStatement()
  ) {
    return 3;
  }
  return 1;
}

function insertViolation(binding: Binding, path: NodePath) {
  const list = binding.constantViolations;
  const existing = list.indexOf(path);
  if (existing !== -1) list.splice(existing, 1);
  const group = violationGroup(path, binding);
  let index = list.findIndex(other => {
    const otherGroup = violationGroup(other, binding);
    return (
      otherGroup > group || (otherGroup === group && !isBefore(other, path))
    );
  });
  if (index === -1) index = list.length;
  list.splice(index, 0, path);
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

// `Scope#crawl` registers the name of a function expression as a `local`
// binding of its scope, right after the parameters. A name given after the
// last crawl (by `ensureFunctionName`) can be registered elsewhere, or not at
// all when the function declares the same name.
function hasOwnNameAsCrawled(scope: Scope) {
  const { node } = scope.path;
  if (!t.isFunctionExpression(node) || !node.id) return true;
  for (const name of Object.keys(scope.bindings)) {
    const binding = scope.bindings[name];
    if (binding.kind !== "param") {
      return binding.kind === "local" && binding.identifier === node.id;
    }
  }
  return false;
}

// Puts `addedNames` among the bindings of `scope` where the crawl registers
// them: at the place of the first name in `oldKeys` that was removed, or else
// before the first binding declared after `statement`.
function placeNewBindings(
  scope: Scope,
  oldKeys: string[],
  removedNames: Set<string>,
  addedNames: string[],
  statement: NodePath,
) {
  if (addedNames.length === 0) return;
  const { bindings } = scope;
  let index = oldKeys.findIndex(name => removedNames.has(name));
  if (index === -1) {
    index = oldKeys.findIndex(
      name => !isBefore(bindings[name].path, statement),
    );
    // They are already last.
    if (index === -1) return;
  }
  scope.bindings = Object.create(null);
  oldKeys.forEach((name, i) => {
    if (i === index) {
      for (const addedName of addedNames) {
        scope.bindings[addedName] = bindings[addedName];
      }
    }
    if (!removedNames.has(name)) scope.bindings[name] = bindings[name];
  });
}

// Whether `path` is still where it was recorded: attached through its
// ancestors up to `root`. `attached` holds paths already found attached.
function isAttached(path: NodePath, root: NodePath, attached: Set<NodePath>) {
  const visited = [];
  for (
    let current = path;
    current !== root && !attached.has(current);
    current = current.parentPath!
  ) {
    const { parentPath, node, listKey, key } = current;
    if (!parentPath?.node || !node) return false;
    const container = listKey
      ? (parentPath.node as any)[listKey]
      : parentPath.node;
    if (current.container !== container || container[key!] !== node) {
      return false;
    }
    visited.push(current);
  }
  for (const current of visited) attached.add(current);
  return true;
}

function isReferenceTo(
  path: NodePath,
  name: string,
  root: NodePath,
  attached: Set<NodePath>,
) {
  const { node } = path;
  return (
    (path.isExportDeclaration() ||
      ((t.isIdentifier(node) || t.isJSXIdentifier(node)) &&
        node.name === name)) &&
    isAttached(path, root, attached)
  );
}

function isViolationOf(
  path: NodePath,
  name: string,
  root: NodePath,
  attached: Set<NodePath>,
) {
  const names =
    path.isAssignmentExpression() ||
    path.isUpdateExpression() ||
    path.isUnaryExpression({ operator: "delete" }) ||
    path.isForXStatement()
      ? path.getAssignmentIdentifiers()
      : t.getBindingIdentifiers(path.node);
  return Object.hasOwn(names, name) && isAttached(path, root, attached);
}

// Whether `binding` points to a declaration of the kind it has.
function isDeclaredAs(
  binding: Binding,
  root: NodePath,
  attached: Set<NodePath>,
) {
  const { path, kind, identifier } = binding;
  const { node } = path;
  let id;
  if (path.isVariableDeclarator()) {
    const declarationKind = path.parent.kind;
    if (
      kind !==
      (declarationKind === "using" || declarationKind === "await using"
        ? "const"
        : declarationKind)
    ) {
      return false;
    }
    id = path.node.id;
  } else if (kind === "hoisted") {
    if (!path.isFunctionDeclaration()) return false;
    id = path.node.id;
  } else if (kind === "let") {
    if (path.isClassDeclaration()) id = path.node.id;
    else if (path.isCatchClause()) id = path.node.param;
    else return false;
  } else if (kind === "local") {
    if (path !== root) return false;
    id = (node as t.FunctionExpression).id;
  } else if (kind === "param") {
    if (path.listKey !== "params" || path.parentPath !== root) return false;
    id = node;
  } else if (kind !== "module" && kind !== "unknown") {
    return false;
  }
  // A pattern declares the identifier somewhere inside it.
  return (
    (!t.isIdentifier(id) || id === identifier) &&
    isAttached(path, root, attached)
  );
}

// Whether the bindings of `scope` are what a crawl would register for the
// nodes they point to. Other plugins can replace or remove those nodes
// without updating the scope; then only a crawl gets the bindings right.
function hasCurrentBindings(scope: Scope) {
  const root = scope.path;
  const attached = new Set<NodePath>();
  for (const name of Object.keys(scope.bindings)) {
    const binding = scope.bindings[name];
    if (binding.scope !== scope) continue;
    const { kind, path, constantViolations, referencePaths } = binding;
    // The crawl creates the binding again: a `let` or `const` that has since
    // been turned into a `var` in a loop (by block scoping) is then
    // reassigned by its own declaration.
    if (
      (kind === "var" || kind === "hoisted") &&
      !constantViolations.includes(path) &&
      isInitInLoop(path)
    ) {
      constantViolations.unshift(path);
      binding.constant = false;
    }
    if (
      !isDeclaredAs(binding, root, attached) ||
      binding.references !== referencePaths.length ||
      binding.referenced !== referencePaths.length > 0 ||
      (kind !== "module" &&
        binding.constant !== (constantViolations.length === 0))
    ) {
      return false;
    }
    for (const reference of referencePaths) {
      if (!isReferenceTo(reference, name, root, attached)) return false;
    }
    for (const violation of constantViolations) {
      if (!isViolationOf(violation, name, root, attached)) return false;
    }
  }
  return true;
}

function updateScope(
  scope: Scope,
  oldNode: t.VariableDeclaration,
  oldDeclarators: Set<NodePath>,
  oldUses: Map<Binding, UsesOfBinding>,
  newPaths: NodePath[],
) {
  const programScope = scope.getProgramParent();
  const varScope = scope.getFunctionParent() ?? programScope;
  const declaredNames = Object.keys(t.getBindingIdentifiers(oldNode));
  const isOldDeclarator = (path: NodePath) => oldDeclarators.has(path);

  // Remove the bindings declared by the old declaration, and register those
  // of the new declarations. A `var` that belongs to an outer scope is not
  // registered again by the crawl either.
  const oldKeys = Object.keys(scope.bindings);
  const removed = new Map<Binding, string>();
  for (const name of declaredNames) {
    const binding = scope.getOwnBinding(name);
    if (binding?.scope === scope && isOldDeclarator(binding.path)) {
      removed.set(binding, name);
      delete scope.bindings[name];
    }
  }
  const removedNames = new Set(removed.values());
  const addedNames = [];
  const newDeclarators = new Set<NodePath>();
  for (const path of newPaths) {
    if (path.isVariableDeclaration()) {
      const owner = path.isBlockScoped() ? scope : varScope;
      if (owner === scope) {
        for (const name of Object.keys(path.getBindingIdentifiers())) {
          if (!(name in scope.bindings)) addedNames.push(name);
        }
      }
      owner.registerDeclaration(path);
      for (const declarator of path.get("declarations")) {
        newDeclarators.add(declarator);
      }
    }
  }
  placeNewBindings(scope, oldKeys, removedNames, addedNames, newPaths[0]);

  // Remove the uses inside the old statement. Each binding gets an inserter
  // for the uses inside the new statements.
  const inserters = new Map<
    Binding,
    { reference: (path: NodePath) => void; violation: (path: NodePath) => void }
  >();
  const ownInserters = (binding: Binding, referenceIndex: number) => ({
    reference: makeInserter(
      binding.referencePaths,
      referenceIndex === -1
        ? traversalIndex(binding.referencePaths, newPaths[0])
        : referenceIndex,
    ),
    violation: (path: NodePath) => insertViolation(binding, path),
  });
  const insertersFor = (binding: Binding) => {
    let entry = inserters.get(binding);
    if (entry) return entry;
    if (binding.scope !== scope) {
      // The crawl does not register bindings of outer scopes again: it adds
      // the uses it finds to them, and keeps the uses they had.
      entry = {
        reference: path => binding.reference(path),
        violation: path => binding.reassign(path),
      };
    } else {
      const stale = oldUses.get(binding);
      const violations = binding.constantViolations;
      const redeclarationIndex = violations.findIndex(isOldDeclarator);
      if (redeclarationIndex !== -1) {
        // The new declarators, which `registerDeclaration` added at the end,
        // take the place of the old one.
        const redeclarations = violations.filter(path =>
          newDeclarators.has(path),
        );
        removeStale(
          violations,
          path => isOldDeclarator(path) || newDeclarators.has(path),
        );
        violations.splice(redeclarationIndex, 0, ...redeclarations);
      }
      removeStale(violations, path => !!stale?.constantViolations.has(path));
      entry = ownInserters(
        binding,
        removeStale(
          binding.referencePaths,
          path => !!stale?.references.has(path),
        ),
      );
    }
    inserters.set(binding, entry);
    return entry;
  };
  // A new binding keeps the uses of the removed one from outside the
  // statement.
  for (const [oldBinding, name] of removed) {
    const binding = scope.getBinding(name);
    if (!binding || binding === oldBinding) continue;
    const stale = oldUses.get(oldBinding);
    for (const path of oldBinding.referencePaths) {
      if (!stale?.references.has(path)) binding.referencePaths.push(path);
    }
    for (const path of oldBinding.constantViolations) {
      if (!isOldDeclarator(path) && !stale?.constantViolations.has(path)) {
        binding.constantViolations.push(path);
      }
    }
    inserters.set(binding, ownInserters(binding, -1));
  }
  for (const binding of oldUses.keys()) {
    if (!removed.has(binding)) insertersFor(binding);
  }
  // A name that the old statement redeclared keeps its earlier binding, which
  // no longer has the old declarator as a reassignment.
  for (const name of declaredNames) {
    const binding = scope.getBinding(name);
    if (binding) insertersFor(binding);
  }

  // Add the uses inside the new statements.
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

  for (const binding of inserters.keys()) {
    if (binding.scope !== scope) continue;
    binding.references = binding.referencePaths.length;
    binding.referenced = binding.references > 0;
    // Imports are never constant (see `Binding`'s constructor).
    binding.constant =
      binding.constantViolations.length === 0 &&
      (binding.kind !== "module" || binding.constant);
  }
  scope.data = Object.create(null);
}

/**
 * Records what is needed to update the scope of `path`, a destructuring
 * declaration, after it is replaced. The returned function updates the scope,
 * or crawls it when the update does not apply: in a program (whose crawl also
 * resets the generated uids), outside of a statement list, when another
 * plugin left the scope's bindings different from what a crawl registers, or
 * when the replacement is not a list of new statements in place of the old
 * one.
 */
export function prepareScopeUpdate(
  path: NodePath<t.VariableDeclaration>,
): () => void {
  const { scope, container, key } = path;
  if (
    !Array.isArray(container) ||
    typeof key !== "number" ||
    scope.path.isProgram() ||
    !hasOwnNameAsCrawled(scope) ||
    !hasCurrentBindings(scope)
  ) {
    return () => scope.crawl();
  }
  const oldNode = path.node;
  const oldLength = container.length;
  const nextNode = container[key + 1];
  const oldDeclarators = new Set<NodePath>(path.get("declarations"));
  const oldUses = collectUsesByBinding(path);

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
      scope.crawl();
      return;
    }
    updateScope(scope, oldNode, oldDeclarators, oldUses, newPaths);
  };
}
