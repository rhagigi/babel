import { parseSync, transformSync, traverse } from "@babel/core";
import transformArrowFunctions from "@babel/plugin-transform-arrow-functions";
import transformBlockScoping from "@babel/plugin-transform-block-scoping";
import transformClasses from "@babel/plugin-transform-classes";
import transformFunctionName from "@babel/plugin-transform-function-name";
import transformLogicalAssignmentOperators from "@babel/plugin-transform-logical-assignment-operators";
import transformOptionalChaining from "@babel/plugin-transform-optional-chaining";
import transformParameters from "@babel/plugin-transform-parameters";
import transformDestructuring from "../lib/index.js";

const { NodePath, Scope } = (() => {
  let programPath;
  traverse(parseSync("x", { configFile: false, babelrc: false }), {
    Program(path) {
      programPath = path;
    },
  });
  return {
    NodePath: Object.getPrototypeOf(programPath),
    Scope: Object.getPrototypeOf(programPath.scope),
  };
})();

const location = path => path.getPathLocation();

function recordBinding(scope, name) {
  const binding = scope.bindings[name];
  return [
    location(scope.path),
    name,
    binding.kind,
    binding.constant,
    binding.references,
    binding.referenced,
    location(binding.path),
    binding.referencePaths.map(location),
    binding.constantViolations.map(location),
  ];
}

// The bindings of `scope` and of its ancestors, and the program's globals.
function getBindings(scope) {
  const bindings = [];
  for (let current = scope; current; current = current.parent) {
    for (const name of Object.keys(current.bindings)) {
      bindings.push(recordBinding(current, name));
    }
  }
  return [bindings, Object.keys(scope.getProgramParent().globals)];
}

// The destructuring plugin, calling `onDeclaration(scope)` after each
// declaration it replaces.
function afterEachDeclaration(onDeclaration) {
  return (api, options, dirname) => {
    const plugin = transformDestructuring(api, options, dirname);
    const { VariableDeclaration } = plugin.visitor;
    return {
      ...plugin,
      visitor: {
        ...plugin.visitor,
        VariableDeclaration(path, state) {
          const { node, scope } = path;
          VariableDeclaration.call(this, path, state);
          if (path.node !== node) onDeclaration(scope);
        },
      },
    };
  };
}

// The plugin as it was before it updated the scope: it crawled the scope
// after each declaration.
const crawlingAfterEachDeclaration = afterEachDeclaration(scope =>
  scope.crawl(),
);

const CASES = {
  "patterns with defaults": `
    function Component(props) {
      const { a, b: { c }, d = compute(a) } = props;
      const [value, setValue] = useState(0);
      const [, second, ...others] = props.list;
      return a + c + d + value + second + others.length + setValue;
    }
  `,
  "shadowed names and closures": `
    function f(o, xs) {
      let { a } = o;
      {
        let { a: b, c } = o;
        g(() => b + c + a);
      }
      for (const x of xs) {
        const { a } = x;
        h(() => a);
      }
      return a;
    }
  `,
  "var in a block and redeclared var": `
    function f(o) {
      if (o) {
        var { a } = o;
      }
      var b = 1;
      b = 2;
      var { b, e } = o;
      b++;
      return a + b + e;
    }
  `,
  "defaults that reassign outer bindings": `
    function f(o, z) {
      const { cb = () => z, n = z + 1, set = v => (z = v) } = o;
      z = 2;
      return cb() + n + set(3);
    }
  `,
  "object rest and computed keys": `
    function f(o, k) {
      const { a, ...rest } = o;
      const { [k++]: v, ...others } = rest;
      return [a, rest, v, others, k];
    }
  `,
  "nested and named functions": `
    const outer = function inner(o) {
      var inner;
      const { p } = o;
      return function () {
        const { q = p } = o;
        const [r] = q;
        return r + inner;
      };
    };
  `,
};

describe("scope after converting variable declarations", () => {
  it.each(Object.entries(CASES))("is what a crawl leaves: %s", (_, code) => {
    const results = [];
    transformSync(code, {
      configFile: false,
      babelrc: false,
      plugins: [
        afterEachDeclaration(scope => {
          const bindings = getBindings(scope);
          scope.crawl();
          results.push([bindings, getBindings(scope)]);
        }),
      ],
    });
    expect(results.length).toBeGreaterThan(0);
    for (const [bindings, crawledBindings] of results) {
      expect(bindings).toEqual(crawledBindings);
    }
  });

  it("does not crawl the scope for each declaration", () => {
    const crawl = jest.spyOn(Scope, "crawl");
    const countCrawls = count => {
      crawl.mockClear();
      transformSync(
        `function Component(props) {
          ${Array.from(
            { length: count },
            (_, i) => `const [v${i}, setV${i}] = useState(props.v${i});`,
          ).join("\n")}
          return v0 + setV0;
        }`,
        {
          configFile: false,
          babelrc: false,
          plugins: [transformDestructuring],
        },
      );
      return crawl.mock.calls.length;
    };
    try {
      expect(countCrawls(50)).toBe(countCrawls(1));
    } finally {
      crawl.mockRestore();
    }
  });
});

// Plugins that read the bindings the destructuring plugin leaves, and that
// leave bindings behind that a crawl repairs.
function pipeline(destructuring, tdz) {
  return [
    transformArrowFunctions,
    transformOptionalChaining,
    transformLogicalAssignmentOperators,
    destructuring,
    transformParameters,
    [transformBlockScoping, { tdz }],
    transformFunctionName,
  ];
}

// The output, and every binding of every scope as a later pass reads them.
// `before` runs in a pass of its own first.
function transformWithPipeline(code, destructuring, { before = [], tdz }) {
  const records = [];
  const recordBindings = () => ({
    visitor: {
      Program(path) {
        const scopes = new Set([path.scope]);
        path.traverse({
          Scopable(scopePath) {
            scopes.add(scopePath.scope);
          },
        });
        for (const scope of scopes) {
          for (const name of Object.keys(scope.bindings)) {
            records.push(recordBinding(scope, name));
          }
        }
      },
    },
  });
  const { code: output } = transformSync(code, {
    configFile: false,
    babelrc: false,
    passPerPreset: true,
    presets: [
      ...(before.length > 0 ? [{ plugins: before }] : []),
      { plugins: pipeline(destructuring, tdz) },
      { plugins: [recordBindings] },
    ],
  });
  return { output, records };
}

const PIPELINE_CASES = {
  ...Object.fromEntries(
    Object.entries(CASES).map(([name, code]) => [name, { code }]),
  ),
  "a reassignment that logical assignment replaced": {
    code: `
      function f(a) {
        function set() {
          x &&= 2;
        }
        const { x } = a;
        set();
        return x;
      }
    `,
  },
  "a for-of loop that no longer assigns a binding": {
    code: `
      function f(a) {
        for ([x] of a) {}
        const { x } = a;
        return x;
      }
    `,
  },
  "references that optional chaining replaced, with TDZ checks": {
    code: `
      function f(a) {
        x?.y;
        let { x } = a;
        return x;
      }
    `,
    tdz: true,
  },
  "a for-of pattern before the declaration, with TDZ checks": {
    code: `
      function f(a) {
        for ([x] of a) {}
        const { x } = a;
      }
    `,
    tdz: true,
  },
  "a function's own name and a parameter of the same name": {
    code: `
      const g = function foo(foo) {
        const { a } = foo;
        return foo?.b + a;
      };
    `,
  },
  "a declaration named like the name function-name gives its function": {
    code: `
      const styles = {
        className: value => {
          const { byPass, className } = value;
          return byPass ? className : null;
        },
        cn: function cn(v) {
          const { byPass, cn } = v;
          const { z } = v;
          return byPass ? cn : z;
        },
      };
    `,
  },
  "a use with no source location, recorded by an earlier pass": {
    code: `
      function f(o) {
        const { a, b = a } = o;
        return b;
      }
    `,
    before: [
      ({ types: t }) => ({
        visitor: {
          ReturnStatement(path) {
            const [use] = path.insertBefore(
              t.expressionStatement(
                t.callExpression(t.identifier("g"), [t.identifier("a")]),
              ),
            );
            path.scope
              .getBinding("a")
              .reference(use.get("expression.arguments.0"));
          },
        },
      }),
    ],
  },
  "a destructuring that the parameters plugin created": {
    code: `
      function f({ a, b = a } = {}, c) {
        g(a, c);
        return b;
      }
    `,
  },
  "vars destructured in blocks, then declarations and optional chains": {
    code: `
      function f(o, c) {
        if (c) {
          var { a } = o;
          var [...r] = o;
        }
        {
          var { d } = o;
        }
        const { b } = o;
        return [a?.x, r?.y, b, d];
      }
    `,
  },
  "a var that block scoping moves into a loop function": {
    code: `
      function f(o, xs) {
        while (o.c) {
          for (let i = 0; i < 3; i++) {
            var { ...y } = xs[i];
            g(() => i);
          }
        }
        var {} = o;
        return () => y?.p;
      }
    `,
  },
  "a loop binding that block scoping turned into var": {
    code: `
      function f(data, props) {
        for (const artifact of data.nodes) {
          let count = 0;
          g(() => count++);
          h(artifact?.token);
        }
        const { b } = props;
        return b;
      }
    `,
  },
  "a class that an earlier pass turned into a var": {
    code: `
      function f(o) {
        class K {}
        const { c } = o;
        return [K, c];
      }
    `,
    before: [transformClasses],
  },
  "a reassignment in a block that an earlier pass removed": {
    code: `
      function f(a) {
        let x = 0;
        {
          x = 1;
        }
        const { y } = a;
        return x + y;
      }
    `,
    before: [
      () => ({
        visitor: {
          BlockStatement(path) {
            if (path.parentPath.isBlockStatement()) path.remove();
          },
        },
      }),
    ],
  },
  "a binding that block scoping renamed and moved": {
    code: `
      function f(a) {
        try {
        } catch ({ x }) {}
        let { x } = a;
        return x;
      }
    `,
  },
  "for-of and catch patterns with defaults, then a declaration": {
    code: `
      function f(list, o, def) {
        for (const [a = def] of list) {
          g(a);
        }
        try {
          g();
        } catch ({ m = def }) {
          g(m);
        }
        const { x } = o;
        return [x, def];
      }
    `,
  },
  "an update expression before an assignment": {
    code: `
      function f() {
        const { a } = a++;
        for (;;) {
          g(function () {
            a = 1;
          });
        }
      }
    `,
  },
};

describe("output and bindings with other plugins in the same pass", () => {
  it.each(Object.entries(PIPELINE_CASES))(
    "match crawling after each declaration: %s",
    (_, testCase) => {
      expect(
        transformWithPipeline(testCase.code, transformDestructuring, testCase),
      ).toEqual(
        transformWithPipeline(
          testCase.code,
          crawlingAfterEachDeclaration,
          testCase,
        ),
      );
    },
  );

  // A function whose block declaration has uses of outer bindings.
  const code = `
    function f(o, def) {
      const { a = def } = o;
      if (o) {
        var { b } = o;
        g(() => def);
      }
      const { c } = o;
      return [a, b, c, def];
    }
  `;

  // Makes `target[method]` throw once, the first time `matches` accepts a call
  // while the plugin converts a declaration.
  function transformWithThrow(target, method, matches) {
    const original = target[method];
    let converting = false;
    let threw = false;
    const spy = jest.spyOn(target, method).mockImplementation(function (
      ...args
    ) {
      if (converting && !threw && matches(this, args)) {
        threw = true;
        throw new Error("thrown by the test");
      }
      return original.apply(this, args);
    });
    const destructuring = (api, options, dirname) => {
      const plugin = transformDestructuring(api, options, dirname);
      const { VariableDeclaration } = plugin.visitor;
      return {
        ...plugin,
        visitor: {
          ...plugin.visitor,
          VariableDeclaration(path, state) {
            converting = true;
            try {
              VariableDeclaration.call(this, path, state);
            } finally {
              converting = false;
            }
          },
        },
      };
    };
    try {
      return { ...transformWithPipeline(code, destructuring, {}), threw };
    } finally {
      spy.mockRestore();
    }
  }

  it("crawl when the update throws before the declaration is replaced", () => {
    const { threw, ...result } = transformWithThrow(
      NodePath,
      "get",
      (_, [key]) => key === "declarations",
    );
    expect(threw).toBe(true);
    expect(result).toEqual(
      transformWithPipeline(code, crawlingAfterEachDeclaration, {}),
    );
  });

  it("crawl when the update throws after the declaration is replaced", () => {
    const { threw, ...result } = transformWithThrow(
      Scope,
      "registerDeclaration",
      (_, [path]) => path.isVariableDeclaration() && path.node.start == null,
    );
    expect(threw).toBe(true);
    expect(result).toEqual(
      transformWithPipeline(code, crawlingAfterEachDeclaration, {}),
    );
  });
});
