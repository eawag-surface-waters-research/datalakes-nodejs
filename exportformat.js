// Formats stored Datalakes JSON files for download as CSV or self-describing JSON.
// Pure functions only (no database or Express) so they can be unit tested.
// Must run on Node 8: no optional chaining, nullish coalescing or object spread.

const TIME_PARAMETER_ID = 1;
const UNSET = ["", "none", "na"];

function isSet(value) {
  return (
    value !== null &&
    value !== undefined &&
    !UNSET.includes(String(value).trim().toLowerCase())
  );
}

function isMissing(value) {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "number" && isNaN(value))
  );
}

// ISO 8601 UTC, keeping milliseconds only when they are not zero.
function isoTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().replace(/\.000Z$/, "Z");
}

function unixToIso(seconds) {
  if (typeof seconds !== "number" || !isFinite(seconds)) return null;
  return isoTime(new Date(seconds * 1000));
}

// Files converted when a dataset was first added can hold a key literally named
// "undefined": routes/convert.js parseNCFile writes unticked NetCDF variables to
// outdata[undefined]. It is not a real axis and its contents cannot be identified,
// so downloads leave it out. The stored file is not modified.
const BROKEN_KEY = "undefined";

function cleanData(json) {
  if (!Object.prototype.hasOwnProperty.call(json, BROKEN_KEY)) return json;
  const out = {};
  Object.keys(json).forEach((key) => {
    if (key !== BROKEN_KEY) out[key] = json[key];
  });
  return out;
}

function quote(text) {
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function formatCell(value, isTime) {
  if (isMissing(value)) return "";
  if (isTime) {
    const iso = unixToIso(value);
    return iso === null ? "" : iso;
  }
  return quote(String(value));
}

// Describe each JSON key using its datasetparameters row (axis === key).
// params: rows of datasetparameters joined with parameters (name, description).
function describeParameters(keys, params) {
  const out = {};
  const used = {};
  keys.forEach((key) => {
    const p = (params || []).find((row) => row.axis === key);
    let entry;
    if (!p) {
      entry = {
        csv_column: key,
        name: null,
        unit: null,
        detail: null,
        netcdf_name: null,
        description: null,
        is_time: false,
      };
    } else {
      const isTime = p.parameters_id === TIME_PARAMETER_ID;
      const name = isSet(p.name) ? p.name : isSet(p.parseparameter) ? p.parseparameter : key;
      const unit = isSet(p.unit) ? p.unit : null;
      const detail = isSet(p.detail) ? p.detail : null;
      let column;
      if (isTime) {
        column = "Time (UTC)";
      } else {
        column = name;
        if (detail) column += " - " + detail;
        if (unit) column += " (" + unit + ")";
      }
      entry = {
        csv_column: column,
        name: name,
        unit: unit,
        detail: detail,
        netcdf_name: isSet(p.parseparameter) ? p.parseparameter : null,
        description: isSet(p.description) ? p.description : null,
        is_time: isTime,
      };
    }
    out[key] = entry;
  });

  // Make CSV column names unique: add the NetCDF name, then the key.
  keys.forEach((key) => {
    used[out[key].csv_column] = (used[out[key].csv_column] || 0) + 1;
  });
  keys.forEach((key) => {
    const entry = out[key];
    if (used[entry.csv_column] > 1 && entry.netcdf_name) {
      entry.csv_column += " [" + entry.netcdf_name + "]";
    }
  });
  const seen = {};
  keys.forEach((key) => {
    const entry = out[key];
    if (seen[entry.csv_column]) entry.csv_column += " [" + key + "]";
    seen[entry.csv_column] = true;
  });
  return out;
}

function toLines(rows) {
  return rows.map((row) => row.join(",")).join("\n") + "\n";
}

function jsonToCSV(json, params) {
  json = cleanData(json);
  const keys = Object.keys(json);
  const info = describeParameters(keys, params);
  const header = (key) => quote(info[key].csv_column);
  const cell = (key, value) => formatCell(value, info[key].is_time);
  const rows = [];

  if (!keys.join("").includes("z")) {
    // Table: one column per key.
    let length = 0;
    keys.forEach((key) => {
      if (Array.isArray(json[key])) length = Math.max(length, json[key].length);
    });
    rows.push(keys.map(header));
    for (let i = 0; i < length; i++) {
      rows.push(
        keys.map((key) => cell(key, Array.isArray(json[key]) ? json[key][i] : undefined))
      );
    }
  } else if (
    keys.length === 3 &&
    keys.includes("z") &&
    keys.includes("y") &&
    keys.includes("x")
  ) {
    // Matrix: x across the first row, y down the first column, z in the grid.
    rows.push(
      [quote(info.y.csv_column + " \\ " + info.x.csv_column)].concat(
        json.x.map((v) => cell("x", v))
      )
    );
    for (let i = 0; i < json.y.length; i++) {
      const zrow = Array.isArray(json.z[i]) ? json.z[i] : [];
      rows.push(
        [cell("y", json.y[i])].concat(json.x.map((_, k) => cell("z", zrow[k])))
      );
    }
  } else if (!keys.includes("y1") && !keys.includes("x1")) {
    // Long: one row per (y, x) pair.
    rows.push(keys.map(header));
    for (let i = 0; i < json.y.length; i++) {
      for (let k = 0; k < json.x.length; k++) {
        rows.push(
          keys.map((key) => {
            const values = json[key];
            if (key.includes("z")) {
              return cell(key, Array.isArray(values[i]) ? values[i][k] : undefined);
            } else if (key === "x") {
              return cell(key, values[k]);
            } else if (key === "y") {
              return cell(key, values[i]);
            } else if (Array.isArray(values) && values.length === json.x.length) {
              return cell(key, values[k]);
            } else if (Array.isArray(values) && values.length === json.y.length) {
              return cell(key, values[i]);
            }
            return "";
          })
        );
      }
    }
  } else {
    return false;
  }
  return toLines(rows);
}

// Self-describing JSON download. "data" is the stored object without the broken
// "undefined" key (see cleanData); all other keys and values are unchanged.
function wrapJSON(json, params, info) {
  info = info || {};
  json = cleanData(json);
  return {
    format_version: 2,
    dataset: {
      id: info.id === undefined ? null : info.id,
      title: info.title === undefined ? null : info.title,
      file_id: info.file_id === undefined ? null : info.file_id,
      start: info.start ? isoTime(info.start) : null,
      end: info.end ? isoTime(info.end) : null,
    },
    time_encoding: "Unix seconds since 1970-01-01T00:00:00Z",
    missing_value: null,
    parameters: describeParameters(Object.keys(json), params),
    data: json,
  };
}

// File-name safe UTC timestamp, e.g. 20150330T120000Z.
function safeTimestamp(date) {
  const iso = date === null || date === undefined ? null : isoTime(date);
  if (iso === null) return "unknown";
  return iso.replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
}

// File-name safe title: whitespace and characters Windows forbids become "_".
function safeTitle(title) {
  const t = String(title || "datalakes")
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "_");
  return t || "datalakes";
}

module.exports = {
  formatCell: formatCell,
  describeParameters: describeParameters,
  jsonToCSV: jsonToCSV,
  wrapJSON: wrapJSON,
  safeTimestamp: safeTimestamp,
  safeTitle: safeTitle,
  isoTime: isoTime,
};
