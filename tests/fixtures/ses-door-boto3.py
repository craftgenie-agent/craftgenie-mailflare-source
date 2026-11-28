"""boto3 against the SES door (tests/craftgenie-ses-door.test.mjs): SESv2 Simple, SESv2 Raw and SES v1
SendRawEmail, the last two with a PDF attachment. Prints the three MessageIds as a JSON list."""

import json
import os
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

import boto3

endpoint = os.environ["SES_ENDPOINT"]
options = {
    "endpoint_url": endpoint,
    "region_name": os.environ["SES_REGION"],
    "aws_access_key_id": os.environ["SES_KEY"],
    "aws_secret_access_key": os.environ["SES_SECRET"],
}
sesv2 = boto3.client("sesv2", **options)
ses = boto3.client("ses", **options)


def raw_message(subject):
    message = MIMEMultipart()
    message["From"] = "Shop <owner@example.com>"
    message["To"] = "maya@partner.test"
    message["Subject"] = subject
    message.attach(MIMEText("Your invoice is attached.", "plain", "utf-8"))
    part = MIMEApplication(b"%PDF-1.4\n% a tiny invoice\n", "pdf")
    part.add_header("Content-Disposition", "attachment", filename="invoice.pdf")
    message.attach(part)
    return message.as_bytes()


ids = [
    sesv2.send_email(
        FromEmailAddress="owner@example.com",
        Destination={"ToAddresses": ["maya@partner.test"]},
        Content={"Simple": {"Subject": {"Data": "boto3 simple"}, "Body": {"Text": {"Data": "Hello from boto3."}}}},
    )["MessageId"],
    sesv2.send_email(Content={"Raw": {"Data": raw_message("boto3 raw v2")}})["MessageId"],
    ses.send_raw_email(RawMessage={"Data": raw_message("boto3 raw v1")})["MessageId"],
]
print(json.dumps(ids))
