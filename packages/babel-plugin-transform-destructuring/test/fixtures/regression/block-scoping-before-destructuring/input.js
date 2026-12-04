function f(xs) {
  for (const x of xs) {
    const { c } = x;
    const { d } = c;
    use(d);
  }
}
