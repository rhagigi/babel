function f(a) {
  var _iterator = babelHelpers.createForOfIteratorHelper(a),
    _step;
  try {
    for (_iterator.s(); !(_step = _iterator.n()).done;) {
      _step.value, babelHelpers.readOnlyError("x");
    }
  } catch (err) {
    _iterator.e(err);
  } finally {
    _iterator.f();
  }
  var x = a.x;
  return x;
}
