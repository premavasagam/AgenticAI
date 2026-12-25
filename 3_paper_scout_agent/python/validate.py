"""JSON helpers for Paper Scout: parse the LLM's reply and validate tool arguments against each tool's schema.

validate() is the same small JSON-Schema validator as in Session 2 (Paper Skim); extension/lib/validate.js
mirrors it, so the Python CLI and the extension give the model exactly the same error messages.
"""
from __future__ import annotations

import json
import re

def _type_of(v) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int):
        return "integer"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    if isinstance(v, dict):
        return "object"
    return type(v).__name__


def _type_ok(expected: str, v) -> bool:
    t = _type_of(v)
    if expected == "number":
        return t in ("number", "integer")
    if expected == "integer":  # JSON 3.0 counts as an integer, same as in JavaScript
        return t == "integer" or (t == "number" and float(v).is_integer())
    return t == expected


def validate(schema: dict, value, path: str = "$", errors: list | None = None) -> list[str]:
    """Return readable errors like '$.terms[2].quote: is required'. Supports the keywords our schemas use."""
    errors = [] if errors is None else errors
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_type_ok(t, value) for t in types):
            errors.append(f"{path}: expected {' or '.join(types)}, got {_type_of(value)}")
            return errors
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: must be one of {', '.join(map(str, schema['enum']))} (got {json.dumps(value)})")
    if isinstance(value, str):
        n = len(value.strip())
        if "minLength" in schema and n < schema["minLength"]:
            errors.append(f"{path}: must not be empty" if n == 0 else f"{path}: too short (min {schema['minLength']} chars)")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{path}: too long (max {schema['maxLength']} chars)")
    if _type_of(value) in ("integer", "number"):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{path}: must be >= {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{path}: must be <= {schema['maximum']}")
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{path}: has {len(value)} items, needs at least {schema['minItems']}")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{path}: has {len(value)} items, allowed at most {schema['maxItems']}")
        for i, item in enumerate(value):
            validate(schema.get("items", {}), item, f"{path}[{i}]", errors)
    if isinstance(value, dict):
        for k in schema.get("required", []):
            if k not in value:
                errors.append(f"{path}.{k}: is required")
        props = schema.get("properties", {})
        for k, sub in props.items():
            if k in value:
                validate(sub, value[k], f"{path}.{k}", errors)
        if schema.get("additionalProperties") is False:
            for k in value:
                if k not in props:
                    errors.append(f"{path}.{k}: unexpected property")
    return errors




def parse_json_reply(raw: str):
    """Return (obj, None) or (None, error). Tolerates ```json fences and chatter around the object."""
    if not raw or not raw.strip():
        return None, "The reply was empty."
    s = re.sub(r"^```(?:json)?\s*|```\s*$", "", raw.strip(), flags=re.I)
    start, end = s.find("{"), s.rfind("}")
    if start == -1:
        return None, "The reply did not contain a JSON object."
    if end <= start:
        return None, "The JSON object is incomplete (no closing brace); the reply looks cut off."
    try:
        return json.loads(s[start:end + 1]), None
    except json.JSONDecodeError as e:
        return None, f"The reply was not valid JSON ({e.msg} at line {e.lineno} column {e.colno})."



def apply_defaults(schema: dict, args: dict) -> dict:
    """Fill in "default" values for optional top-level arguments the model left out."""
    out = dict(args)
    for k, sub in schema.get("properties", {}).items():
        if k not in out and "default" in sub:
            out[k] = sub["default"]
    return out
