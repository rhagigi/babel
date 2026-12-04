function f() {
  {
    var [x] = [[1, 2]];
  }
  var [p, q] = x;
  return g(...x, p, q);
}
