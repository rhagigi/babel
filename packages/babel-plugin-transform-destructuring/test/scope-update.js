import { parseSync, transformSync, traverse } from "@babel/core";
import transformDestructuring from "../lib/index.js";

// The bindings of `scope` and of its ancestors, and the program's globals.
function getBindings(scope) {
  const bindings = [];
  for (let current = scope; current; current = current.parent) {
    for (const [name, binding] of Object.entries(current.bindings)) {
      bindings.push([
        current.path.getPathLocation(),
        name,
        binding.kind,
        binding.constant,
        binding.references,
        binding.referenced,
        binding.path.getPathLocation(),
        binding.referencePaths.map(path => path.getPathLocation()),
        binding.constantViolations.map(path => path.getPathLocation()),
      ]);
    }
  }
  return [bindings, Object.keys(scope.getProgramParent().globals)];
}

// After each declaration that the plugin converts, the scope as the plugin
// leaves it, and as the crawl that the plugin used to run leaves it.
function transformAndCrawlAfterEachDeclaration(code) {
  const results = [];
  const crawlAfterEachDeclaration = (api, options, dirname) => {
    const plugin = transformDestructuring(api, options, dirname);
    const { VariableDeclaration } = plugin.visitor;
    return {
      ...plugin,
      visitor: {
        ...plugin.visitor,
        VariableDeclaration(path, state) {
          const { node, scope } = path;
          VariableDeclaration.call(this, path, state);
          if (path.node !== node) {
            const bindings = getBindings(scope);
            scope.crawl();
            results.push([bindings, getBindings(scope)]);
          }
        },
      },
    };
  };
  transformSync(code, {
    configFile: false,
    babelrc: false,
    plugins: [crawlAfterEachDeclaration],
  });
  return results;
}

function countCrawls(code) {
  let scopePrototype;
  traverse(parseSync("", { configFile: false, babelrc: false }), {
    Program(path) {
      scopePrototype = Object.getPrototypeOf(path.scope);
    },
  });
  const crawl = jest.spyOn(scopePrototype, "crawl");
  try {
    transformSync(code, {
      configFile: false,
      babelrc: false,
      plugins: [transformDestructuring],
    });
    return crawl.mock.calls.length;
  } finally {
    crawl.mockRestore();
  }
}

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
  it.each(Object.entries(CASES))(
    "leaves the scope as a crawl: %s",
    (_, code) => {
      const results = transformAndCrawlAfterEachDeclaration(code);
      expect(results.length).toBeGreaterThan(0);
      for (const [bindings, crawledBindings] of results) {
        expect(bindings).toEqual(crawledBindings);
      }
    },
  );

  it("does not crawl the scope for each declaration", () => {
    const component = count =>
      `function Component(props) {
        ${Array.from(
          { length: count },
          (_, i) => `const [v${i}, setV${i}] = useState(props.v${i});`,
        ).join("\n")}
        return v0 + setV0;
      }`;
    expect(countCrawls(component(50))).toBe(countCrawls(component(1)));
  });
});
