const SUPPORTED_SAVED_VARIABLES_SCHEMA = 4;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*/;
const SINGLE_CHARACTER_ESCAPES = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  '"': '"',
  "'": "'",
};

// A Lua table whose keys are exactly 1..n becomes an array, any other an
// object. An empty table is an object: Lua does not tell the two apart.
function tableFromEntries(entries) {
  if (!entries.length) return {};

  const integerKeys = entries
    .map(([key]) => key)
    .filter((key) => Number.isInteger(key) && key >= 1);
  const isArray =
    integerKeys.length === entries.length &&
    new Set(integerKeys).size === entries.length &&
    Math.max(...integerKeys) === entries.length;

  if (isArray) {
    const array = new Array(entries.length);
    for (const [key, value] of entries) array[key - 1] = value;
    return array;
  }

  const object = {};
  for (const [key, value] of entries) object[String(key)] = value;
  return object;
}

class LuaReader {
  constructor(source) {
    this.source = source;
    this.index = 0;
  }

  fail(message) {
    const start = Math.max(0, this.index - 30);
    const end = Math.min(this.source.length, this.index + 30);
    const context = this.source.slice(start, end).replace(/\s+/g, " ");
    throw new Error(`${message} near \"${context}\"`);
  }

  skipIgnored() {
    while (this.index < this.source.length) {
      if (/\s/.test(this.source[this.index])) {
        this.index += 1;
        continue;
      }

      if (this.source.startsWith("--[[", this.index)) {
        const end = this.source.indexOf("]]", this.index + 4);
        this.index = end === -1 ? this.source.length : end + 2;
        continue;
      }

      if (this.source.startsWith("--", this.index)) {
        const end = this.source.indexOf("\n", this.index + 2);
        this.index = end === -1 ? this.source.length : end + 1;
        continue;
      }

      break;
    }
  }

  peek(value) {
    this.skipIgnored();
    return this.source.startsWith(value, this.index);
  }

  consume(value) {
    this.skipIgnored();

    if (!this.source.startsWith(value, this.index)) {
      this.fail(`Expected ${value}`);
    }

    this.index += value.length;
  }

  readIdentifier() {
    this.skipIgnored();
    const match = this.source.slice(this.index).match(IDENTIFIER_PATTERN);

    if (!match) {
      this.fail("Expected identifier");
    }

    this.index += match[0].length;
    return match[0];
  }

  readString() {
    this.skipIgnored();
    const quote = this.source[this.index];

    if (quote !== '"' && quote !== "'") {
      this.fail("Expected string");
    }

    this.index += 1;
    let output = "";
    // A Lua "\ddd" escape is one byte, not one character: consecutive byte
    // escapes are decoded together as UTF-8 (e.g. "\195\164" is "ä").
    let bytes = [];
    const flushBytes = () => {
      if (!bytes.length) return;
      output += Buffer.from(bytes).toString("utf8");
      bytes = [];
    };

    while (this.index < this.source.length) {
      const character = this.source[this.index++];

      if (character === quote) {
        flushBytes();
        return output;
      }

      if (character !== "\\") {
        flushBytes();
        output += character;
        continue;
      }

      if (this.index >= this.source.length) {
        this.fail("Unterminated string escape");
      }

      const escaped = this.source[this.index++];
      const unescaped = SINGLE_CHARACTER_ESCAPES[escaped];

      if (unescaped !== undefined) {
        flushBytes();
        output += unescaped;
        continue;
      }

      if (/\d/.test(escaped)) {
        let digits = escaped;

        while (digits.length < 3 && /\d/.test(this.source[this.index] || "")) {
          digits += this.source[this.index++];
        }

        if (Number(digits) > 255) this.fail("Invalid decimal escape");
        bytes.push(Number(digits));
        continue;
      }

      flushBytes();
      output += escaped;
    }

    this.fail("Unterminated string");
  }

  readNumber() {
    this.skipIgnored();
    const match = this.source
      .slice(this.index)
      .match(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/);

    if (!match) {
      this.fail("Expected number");
    }

    this.index += match[0].length;
    return Number(match[0]);
  }

  readValue() {
    this.skipIgnored();
    const character = this.source[this.index];

    if (character === "{") {
      return this.readTable();
    }

    if (character === '"' || character === "'") {
      return this.readString();
    }

    if (/[+\-.\d]/.test(character || "")) {
      return this.readNumber();
    }

    const identifier = this.readIdentifier();

    if (identifier === "true") return true;
    if (identifier === "false") return false;
    if (identifier === "nil") return null;

    this.fail(`Unsupported Lua value ${identifier}`);
  }

  readTable() {
    this.consume("{");
    const entries = [];
    let implicitIndex = 1;

    while (!this.peek("}")) {
      let key;
      let value;

      if (this.peek("[")) {
        this.consume("[");
        key = this.readValue();
        this.consume("]");
        this.consume("=");
        value = this.readValue();
      } else {
        const entryStart = this.index;
        this.skipIgnored();
        const match = this.source.slice(this.index).match(IDENTIFIER_PATTERN);

        if (match) {
          const possibleKey = this.readIdentifier();

          if (this.peek("=")) {
            this.consume("=");
            key = possibleKey;
            value = this.readValue();
          } else {
            this.index = entryStart;
          }
        }

        if (value === undefined) {
          key = implicitIndex++;
          value = this.readValue();
        }
      }

      entries.push([key, value]);

      if (this.peek(",")) this.consume(",");
      else if (this.peek(";")) this.consume(";");
      else if (!this.peek("}")) this.fail("Expected table separator");
    }

    this.consume("}");

    return tableFromEntries(entries);
  }
}

export function parseSavedVariables(source, variableName = "GuildweaverDB") {
  const assignment = new RegExp(`(?:^|\\n)\\s*${variableName}\\s*=`).exec(source);

  if (!assignment) {
    throw new Error(`${variableName} assignment was not found`);
  }

  const equalsIndex = source.indexOf("=", assignment.index);
  const reader = new LuaReader(source);
  reader.index = equalsIndex + 1;
  return reader.readValue();
}

export function savedVariablesSchemaVersion(database) {
  const version = Number(database?.schemaVersion);
  return Number.isInteger(version) && version >= 1 ? version : 0;
}

export function assertSupportedSavedVariablesSchema(database) {
  const version = savedVariablesSchemaVersion(database);

  if (version > SUPPORTED_SAVED_VARIABLES_SCHEMA) {
    throw new Error(
      `Unsupported Guildweaver SavedVariables schema ${version}; bridge supports through ${SUPPORTED_SAVED_VARIABLES_SCHEMA}`,
    );
  }

  return version;
}

export function outboundTelemetry(database) {
  const telemetry = database?.sync?.outbound?.telemetry;

  if (!telemetry || typeof telemetry !== "object" || Array.isArray(telemetry)) {
    return {};
  }

  return telemetry;
}
