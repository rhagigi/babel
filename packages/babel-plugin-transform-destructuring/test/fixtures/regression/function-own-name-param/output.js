var g = function foo(foo) {
  var _foo = foo,
    a = _foo.a;
  return (foo === null || foo === void 0 ? void 0 : foo.b) + a;
};
var styles = {
  className: function className(value) {
    var byPass = value.byPass,
      className = value.className;
    return byPass ? className : null;
  }
};
