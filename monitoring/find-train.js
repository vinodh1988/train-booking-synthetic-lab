var data = JSON.parse(response.getResponseBody());
if (!data.trains || !data.trains.length || !data.trains[0].id) {
  api.fail("No departures were returned.");
} else {
  api.setValue("trainId", data.trains[0].id);
}
