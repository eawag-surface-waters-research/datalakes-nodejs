const Router = require("express-promise-router");
const router = new Router();
const netcdf4 = require("netcdf4");
var Archiver = require("archiver");
const fs = require("fs");
const { promisify } = require("util");
const readFileAsync = promisify(fs.readFile);
const db = require("../db");
const { isInt, error, logger } = require("../functions");
const zip = require("express-zip");
const creds = require("../config");
const path = require("path");
const { Readable } = require("stream");
const {
  jsonToCSV,
  wrapJSON,
  safeTimestamp,
  safeTitle,
} = require("../exportformat");

checkInt = (ids) => {
  var ver = true;
  for (var i = 0; i < ids.length; i++) {
    if (!isInt(ids[i])) {
      ver = false;
    }
  }
  return ver;
};

// Dataset parameters with their names, used to label CSV columns and JSON keys.
async function loadParams(datasets_id) {
  var { rows } = await db.query(
    "SELECT dp.*, p.name, p.description FROM datasetparameters dp LEFT JOIN parameters p ON p.id = dp.parameters_id WHERE dp.datasets_id = $1 ORDER BY dp.id",
    [datasets_id]
  );
  return rows;
}

function readJSON(filelink) {
  return JSON.parse(fs.readFileSync(filelink));
}

function downloadName(dataset, file, extension) {
  return `${safeTitle(dataset.title)}_${safeTimestamp(
    file.mindatetime
  )}_${safeTimestamp(file.maxdatetime)}_${file.id}.${extension}`;
}

function wrapFile(json, dataset, file, params) {
  return wrapJSON(json, params, {
    id: dataset.id,
    title: dataset.title,
    file_id: file.id,
    start: file.mindatetime,
    end: file.maxdatetime,
  });
}

// A stream whose content is only built when it is first read. Archiver reads
// entries one at a time, so only one wrapped file is held in memory at once.
function lazyContent(build) {
  var done = false;
  return new Readable({
    read() {
      if (done) return;
      done = true;
      var content;
      try {
        content = build();
      } catch (e) {
        process.nextTick(() => this.emit("error", e));
        return;
      }
      this.push(content);
      this.push(null);
    },
  });
}

function isReadable(filelink) {
  try {
    fs.accessSync(filelink, fs.constants.R_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function addReadme(archive, dataset) {
  try {
    let repo = fs.readdirSync(`git/${dataset.repositories_id}`);
    for (var f = 0; f < repo.length; f++) {
      let readme = `git/${dataset.repositories_id}/${repo[f]}/README.md`;
      if (fs.existsSync(readme)) {
        archive.file(readme, { name: "README.md" });
      }
    }
  } catch (e) {
    console.error(e);
  }
}

/**
 * @swagger
 * /download/csv/{file_id}:
 *  get:
 *    tags:
 *       ['Download']
 *    description: Download csv file based on its ID, password or API_KEY required to download embargoed datasets. Columns are named "Parameter (unit)", times are ISO 8601 in UTC (e.g. 2015-03-30T12:00:00Z) and empty cells are missing values.
 *    parameters:
 *       - in: path
 *         name: file_id
 *         required: true
 *         type: integer
 *         minimum: 1
 *         description: The file ID.
 *       - in: query
 *         name: password
 *         type: string
 *         description: Password to allow access to embargoed data. Leave blank for unembargoed data or for data outside the embargo period.
 *    responses:
 *      '200':
 *        description: A successful response
 */
router.get("/csv/:fileid/:password?", async (req, res, next) => {
  var fileid = req.params.fileid;
  if (!isInt(fileid)) {
    return next(error(400, "ID must be an integer"));
  }
  var { rows: files } = await db.query("SELECT * FROM files WHERE id = $1", [
    fileid,
  ]);
  if (files.length < 1) {
    return next(error(404, "File doesn't exist"));
  }
  var file = files[0];

  if (file.filetype !== "json") {
    var { rows: jsonfiles } = await db.query(
      "SELECT * FROM files WHERE filelineage = $1",
      [fileid]
    );
    if (jsonfiles.length < 1) {
      return next(
        error(404, "CSV convertion is only possible for JSON files not NetCDF.")
      );
    } else {
      file = jsonfiles[0];
    }
  }

  db.query("UPDATE datasets SET downloads = downloads + 1 WHERE id = $1", [
    file.datasets_id,
  ]);
  var { rows: datasets } = await db.query(
    "SELECT * FROM datasets WHERE id = $1",
    [file.datasets_id]
  );
  if (datasets.length < 1) {
    return next(error(404, "Error downloading file, dataset not found"));
  }
  var dataset = datasets[0];

  if (dataset.datasource !== "internal") {
    return next(
      error(404, "Datalakes does not allow downloading of external datasets")
    );
  }

  // Check password
  if (
    dataset.password !== "none" &&
    dataset.embargo > 0 &&
    creds.API_KEY !== req.header("api_key")
  ) {
    if (dataset.password !== req.query.password) {
      let embargoDate =
        new Date().getTime() - dataset.embargo * 30.4167 * 24 * 60 * 60 * 1000;
      var fileDate = new Date(file.maxdatetime).getTime();
      if (fileDate > embargoDate) {
        return next(
          error(
            403,
            `Permission denied. This dataset has a ${
              dataset.embargo
            } month embargo period. Data before ${new Date(
              embargoDate
            )} is freely accessible.`
          )
        );
      }
    }
  }

  // Convert JSON to CSV
  var params = await loadParams(dataset.id);
  var csv;
  try {
    csv = jsonToCSV(readJSON(file.filelink), params);
  } catch (e) {
    console.error(e);
    csv = false;
  }
  if (!csv) {
    return next(error(404, "Failed to convert file."));
  }
  // res.attachment encodes non-ASCII titles; setHeader would throw on them.
  res.attachment(downloadName(dataset, file, "csv"));
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Pragma", "no-cache");
  res.status(200).send(csv);
});

/**
 * @swagger
 * /download/{file_id}:
 *  get:
 *    tags:
 *       ['Download']
 *    description: Download specific file based on its ID, password or API_KEY required to download embargoed datasets. NetCDF files are returned unchanged. JSON files are returned as {format_version, dataset, time_encoding, missing_value, parameters, data}, where data holds the values keyed by axis (times in Unix seconds, UTC) and parameters describes each key.
 *    parameters:
 *       - in: path
 *         name: file_id
 *         required: true
 *         type: integer
 *         minimum: 1
 *         description: The file ID.
 *       - in: query
 *         name: password
 *         type: string
 *         description: Password to allow access to embargoed data. Leave blank for unembargoed data or for data outside the embargo period.
 *    responses:
 *      '200':
 *        description: A successful response
 */
router.get("/:fileid/:password?", async (req, res, next) => {
  var fileid = req.params.fileid;
  if (!isInt(fileid)) {
    return next(error(400, "ID must be an integer"));
  }
  var { rows: files } = await db.query("SELECT * FROM files WHERE id = $1", [
    fileid,
  ]);
  if (files.length < 1) {
    return next(error(404, "File doesn't exist"));
  }
  var file = files[0];
  db.query("UPDATE datasets SET downloads = downloads + 1 WHERE id = $1", [
    file.datasets_id,
  ]);
  var { rows: datasets } = await db.query(
    "SELECT * FROM datasets WHERE id = $1",
    [file.datasets_id]
  );
  if (datasets.length < 1) {
    return next(error(404, "Error downloading file, dataset not found"));
  }
  var dataset = datasets[0];

  if (dataset.datasource !== "internal") {
    return next(
      error(404, "Datalakes does not allow downloading of external datasets")
    );
  }

  // Check password
  if (
    dataset.password !== "none" &&
    dataset.embargo > 0 &&
    creds.API_KEY !== req.header("api_key")
  ) {
    if (dataset.password !== req.query.password) {
      var fileDate;
      let embargoDate =
        new Date().getTime() - dataset.embargo * 30.4167 * 24 * 60 * 60 * 1000;
      if (file.filetype === "nc") {
        var { rows } = await db.query(
          "SELECT * FROM files WHERE filelineage = $1",
          [file.id]
        );
        if (rows.length < 1) {
          return next(
            error(404, "Error downloading file, can't find datetime")
          );
        }
        fileDate = new Date(rows[0].maxdatetime).getTime();
      } else {
        fileDate = new Date(file.maxdatetime).getTime();
      }
      if (fileDate > embargoDate) {
        return next(
          error(
            403,
            `Permission denied. This dataset has a ${
              dataset.embargo
            } month embargo period. Data before ${new Date(
              embargoDate
            )} is freely accessible.`
          )
        );
      }
    }
  }

  if (file.filetype === "json") {
    var params = await loadParams(dataset.id);
    var content;
    try {
      content = JSON.stringify(
        wrapFile(readJSON(file.filelink), dataset, file, params)
      );
    } catch (e) {
      console.error(e);
      return next(error(404, "Failed to read file."));
    }
    res.attachment(downloadName(dataset, file, "json"));
    return res.status(200).send(content);
  }
  res.download(file.filelink, path.basename(file.filelink));
});

/**
 * @swagger
 * /download/csv:
 *  post:
 *    tags:
 *       ['Download']
 *    description: Download csv files based on their ID, password or API_KEY required to download embargoed datasets. Columns are named "Parameter (unit)", times are ISO 8601 in UTC (e.g. 2015-03-30T12:00:00Z) and empty cells are missing values.
 *    produces:
 *      - application/zip
 *    parameters:
 *       - in: body
 *         name: file_ids
 *         description: List of file ids to download.
 *         schema:
 *           type: object
 *           required:
 *             - ids
 *           properties:
 *             ids:
 *               type: array
 *               items: {}
 *       - in: query
 *         name: password
 *         type: string
 *         description: Password to allow access to embargoed data. Leave blank for unembargoed data or for data outside the embargo period.
 *    responses:
 *      '200':
 *        description: A successful response
 *        schema:
 *          type: file
 */
router.post("/csv/", async (req, res, next) => {
  var ids = req.body.ids;

  if (ids.length < 1 || !checkInt(ids)) {
    return next(error(400, "Must be a list of integers"));
  }

  var { rows: files } = await db.query(
    "SELECT * FROM files WHERE id = ANY ($1)",
    [ids]
  );

  var datasets_ids = [...new Set(files.map((f) => f.datasets_id))];

  if (datasets_ids.length > 1) {
    return next(error(400, "All files must be part of the same dataset"));
  }

  for (var i = 0; i < files.length; i++) {
    if (files[i].filetype !== "json") {
      let { rows: jsonfiles } = await db.query(
        "SELECT * FROM files WHERE filelineage = $1",
        [files[i].id]
      );
      if (jsonfiles.length < 1) {
        return next(
          error(
            404,
            "CSV convertion is only possible for JSON files not NetCDF."
          )
        );
      } else {
        files[i] = jsonfiles[0];
      }
    }
  }

  var { rows: datasets } = await db.query(
    "SELECT * FROM datasets WHERE id = $1",
    [datasets_ids[0]]
  );

  if (datasets.length < 1) {
    return next(error(404, "Error downloading file, dataset not found"));
  }
  var dataset = datasets[0];

  if (dataset.datasource !== "internal") {
    return next(
      error(404, "Datalakes does not allow downloading of external datasets")
    );
  }

  if (
    dataset.password !== "none" &&
    dataset.embargo > 0 &&
    creds.API_KEY !== req.header("api_key")
  ) {
    if (dataset.password !== req.query.password) {
      var fileDate = 0;
      let embargoDate =
        new Date().getTime() - dataset.embargo * 30.4167 * 24 * 60 * 60 * 1000;
      for (var file of files) {
        fileDate = Math.max(new Date(file.maxdatetime).getTime());
        if (fileDate > embargoDate) {
          return next(
            error(
              403,
              `Permission denied. This dataset has a ${
                dataset.embargo
              } month embargo period. Data before ${new Date(
                embargoDate
              )} is freely accessible.`
            )
          );
        }
      }
    }
  }

  // Convert every file before streaming, so a failure can still return an error.
  var params = await loadParams(dataset.id);
  var entries = [];
  for (var i = 0; i < files.length; i++) {
    let csv;
    try {
      csv = jsonToCSV(readJSON(files[i].filelink), params);
    } catch (e) {
      console.error(e);
      csv = false;
    }
    if (!csv) {
      return next(error(404, "Failed to convert file."));
    }
    entries.push({ name: downloadName(dataset, files[i], "csv"), csv: csv });
  }

  res.attachment(safeTitle(dataset.title) + ".zip");

  var zip = Archiver("zip");
  zip.pipe(res);

  addReadme(zip, dataset);
  for (var entry of entries) {
    zip.append(entry.csv, { name: entry.name });
  }

  zip.finalize();
});

/**
 * @swagger
 * /download:
 *  post:
 *    tags:
 *       ['Download']
 *    description: Download specific files based on their ID, password or API_KEY required to download embargoed datasets. NetCDF files are included unchanged. JSON files are included as {format_version, dataset, time_encoding, missing_value, parameters, data}, where data holds the values keyed by axis (times in Unix seconds, UTC) and parameters describes each key.
 *    produces:
 *      - application/zip
 *    parameters:
 *       - in: body
 *         name: file_ids
 *         description: List of file ids to download.
 *         schema:
 *           type: object
 *           required:
 *             - ids
 *           properties:
 *             ids:
 *               type: array
 *               items: {}
 *       - in: query
 *         name: password
 *         type: string
 *         description: Password to allow access to embargoed data. Leave blank for unembargoed data or for data outside the embargo period.
 *    responses:
 *      '200':
 *        description: A successful response
 *        schema:
 *          type: file
 */
router.post("/", async (req, res, next) => {
  var ids = req.body.ids;

  if (ids.length < 1 || !checkInt(ids)) {
    return next(error(400, "Must be a list of integers"));
  }

  var { rows: files } = await db.query(
    "SELECT * FROM files WHERE id = ANY ($1)",
    [ids]
  );

  var datasets_ids = [...new Set(files.map((f) => f.datasets_id))];

  if (datasets_ids.length > 1) {
    return next(error(400, "All files must be part of the same dataset"));
  }

  var { rows: datasets } = await db.query(
    "SELECT * FROM datasets WHERE id = $1",
    [datasets_ids[0]]
  );

  if (datasets.length < 1) {
    return next(error(404, "Error downloading file, dataset not found"));
  }
  var dataset = datasets[0];

  if (dataset.datasource !== "internal") {
    return next(
      error(404, "Datalakes does not allow downloading of external datasets")
    );
  }

  logger(
    "post",
    "download",
    "Creating download package for repo: " + dataset.title
  );

  if (
    dataset.password !== "none" &&
    dataset.embargo > 0 &&
    creds.API_KEY !== req.header("api_key")
  ) {
    if (dataset.password !== req.query.password) {
      var fileDate = 0;
      let embargoDate =
        new Date().getTime() - dataset.embargo * 30.4167 * 24 * 60 * 60 * 1000;
      for (var file of files) {
        if (file.filetype === "nc") {
          var { rows } = await db.query(
            "SELECT * FROM files WHERE filelineage = $1",
            [file.id]
          );
          if (rows.length < 1) {
            return next(
              error(404, "Error downloading file, can't find datetime")
            );
          }
          fileDate = Math.max(
            fileDate,
            new Date(rows[0].maxdatetime).getTime()
          );
        } else {
          fileDate = Math.max(new Date(file.maxdatetime).getTime());
        }
      }

      if (fileDate > embargoDate) {
        return next(
          error(
            403,
            `Permission denied. This dataset has a ${
              dataset.embargo
            } month embargo period. Data before ${new Date(
              embargoDate
            )} is freely accessible.`
          )
        );
      }
    }
  }

  // Check every file can be read before streaming, so a missing file still
  // returns an error. JSON files are wrapped later, one at a time (lazyContent).
  for (var i = 0; i < files.length; i++) {
    if (!isReadable(files[i].filelink)) {
      return next(error(404, "Failed to read file."));
    }
  }
  var params = await loadParams(dataset.id);

  var archive = Archiver("zip");

  archive.on("error", function (err) {
    console.error(err);
    if (res.headersSent) {
      // Part of the zip has been sent: end the connection so the download
      // fails visibly instead of leaving a truncated file.
      res.destroy();
    } else {
      res.status(500).send({ error: err.message });
    }
  });

  archive.on("end", function () {
    logger(
      "post",
      "download",
      `Archive wrote ${Math.round(archive.pointer() / 1000000)}mb`,
      (indent = 1)
    );
    logger("post", "download", "Completed sending zip file");
  });

  res.attachment(safeTitle(dataset.title) + ".zip");
  archive.pipe(res);

  logger("post", "download", "Adding readme to bundle", (indent = 1));
  addReadme(archive, dataset);

  logger("post", "download", "Adding files to bundle", (indent = 1));
  files.forEach((file) => {
    if (file.filetype === "json") {
      archive.append(
        lazyContent(() =>
          JSON.stringify(wrapFile(readJSON(file.filelink), dataset, file, params))
        ),
        { name: downloadName(dataset, file, "json") }
      );
    } else {
      archive.file(file.filelink, { name: path.basename(file.filelink) });
    }
  });
  archive.finalize();
});

module.exports = router;
