import ast
import io
import re
import sys
import tokenize


def comments(source):
    lines = source.splitlines()
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type != tokenize.COMMENT:
            continue
        line, column = token.start
        if line == 1 and column == 0 and token.string.startswith("#!"):
            continue
        if line == 1 and column == 0 and re.match(
            r"#\s*(?:Copyright\b|SPDX-License-Identifier:|@license\b)", token.string, re.I
        ):
            continue
        if (line == 1 or (line == 2 and re.match(r"^[ \t\f]*(?:#|$)", lines[0]))) and re.match(
            r"^[ \t\f]*#.*?coding[:=][ \t]*[-\w.]+", token.line, re.ASCII
        ):
            continue
        yield [line, column, *token.end]
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if ast.get_docstring(node, clean=False) is not None:
                doc = node.body[0]
                start = len(lines[doc.lineno - 1].encode()[:doc.col_offset].decode())
                end = len(lines[doc.end_lineno - 1].encode()[:doc.end_col_offset].decode())
                yield [doc.lineno, start, doc.end_lineno, end]


if __name__ == "__main__":
    if sys.version_info < (3, 10):
        sys.exit("Lint requires Python 3.10 or newer on PATH as python3.")
    for path in sys.argv[1:]:
        try:
            with tokenize.open(path) as file:
                for line, column, *_ in comments(file.read()):
                    print(f"{path}:{line}:{column + 1}: Remove comment or docstring")
        except SyntaxError as error:
            print(f"{path}:{error.lineno or 1}:{error.offset or 1}: {error.msg}")
        except tokenize.TokenError as error:
            line, column = error.args[1]
            print(f"{path}:{line}:{column + 1}: {error.args[0]}")
