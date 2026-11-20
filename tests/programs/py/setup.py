from setuptools import Extension, setup

setup(ext_modules=[Extension("h5ext", ["h5ext.c"])])
