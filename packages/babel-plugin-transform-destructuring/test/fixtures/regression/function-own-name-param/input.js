const g = function foo(foo) {
  const { a } = foo;
  return foo?.b + a;
};

const styles = {
  className: value => {
    const { byPass, className } = value;
    return byPass ? className : null;
  },
};
