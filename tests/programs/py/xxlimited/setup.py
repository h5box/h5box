from setuptools import Extension, setup

setup(
    ext_modules=[Extension("xxlimited", ["xxlimited.c"], py_limited_api=True)],
    options={"bdist_wheel": {"py_limited_api": "cp313"}},
)
