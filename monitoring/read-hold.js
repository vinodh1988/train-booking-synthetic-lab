var data = JSON.parse(response.getResponseBody());
if (!data.holdId) {
  api.fail("Seat hold did not return an ID.");
} else {
  api.setValue("holdId", data.holdId);
}
