if (JSON.parse(response.getResponseBody()).status !== "released") {
  api.fail("Test reservation was not released.");
}
