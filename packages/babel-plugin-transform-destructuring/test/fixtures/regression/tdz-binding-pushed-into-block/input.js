function f(body, state) {
  for (const element of body) {
    if (!element.ok) continue;
    const { node } = element;
    const hasDecorators = !!node.decorators;
    if (node.computed) {
      if (!element.constant) {
        const key = node.key;
        const maybeAssignment = memoise(hasDecorators ? toKey(state, key) : key);
        if (maybeAssignment != null) node.key = maybeAssignment;
      }
    }
    const { key, static: isStatic } = node;
    use(key, isStatic);
  }
}
