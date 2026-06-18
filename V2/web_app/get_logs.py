import urllib.request
try:
    urllib.request.urlopen("http://127.0.0.1:5000/api/recording_status", timeout=2)
except Exception as e:
    print(e)
