function f(a) {
  for (x of a) {}
  const { x } = a;
  return x;
}
