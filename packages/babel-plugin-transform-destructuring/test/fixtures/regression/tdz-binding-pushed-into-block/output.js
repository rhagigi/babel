function f(body, state) {
  for (var element of body) {
    var node = babelHelpers.temporalUndefined,
      hasDecorators = babelHelpers.temporalUndefined;
    if (!element.ok) continue;
    var node = element.node;
    var hasDecorators = !!node.decorators;
    if (node.computed) {
      if (!element.constant) {
        var _key2 = babelHelpers.temporalUndefined,
          maybeAssignment = babelHelpers.temporalUndefined;
        var _key = babelHelpers.temporalRef(node, "node").key;
        var maybeAssignment = memoise(babelHelpers.temporalRef(hasDecorators, "hasDecorators") ? toKey(state, babelHelpers.temporalRef(_key, "key")) : babelHelpers.temporalRef(_key, "key"));
        if (maybeAssignment != null) babelHelpers.temporalRef(node, "node").key = babelHelpers.temporalRef(maybeAssignment, "maybeAssignment");
      }
    }
    var _node = node,
      _key2 = _node.key,
      isStatic = _node.static;
    use(_key2, isStatic);
  }
}
