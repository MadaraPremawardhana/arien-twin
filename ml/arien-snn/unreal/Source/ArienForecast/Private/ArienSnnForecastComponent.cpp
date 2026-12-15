// ARIEN SNN-1 forecast client. Targets UE 5.5-5.7. Not compiled or run yet.

#include "ArienSnnForecastComponent.h"

#include "Dom/JsonObject.h"
#include "HttpModule.h"
#include "Interfaces/IHttpResponse.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"

void UArienSnnForecastComponent::RequestForecast(double Latitude, double Longitude, float TiltDeg, float AzimuthDeg, float Kwp, const FString& WeatherJson)
{
	TSharedRef<FJsonObject> Body = MakeShared<FJsonObject>();
	Body->SetNumberField(TEXT("latitude"), Latitude);
	Body->SetNumberField(TEXT("longitude"), Longitude);
	Body->SetNumberField(TEXT("tilt"), TiltDeg);
	Body->SetNumberField(TEXT("azimuth"), FMath::Fmod(AzimuthDeg + 360.f, 360.f));
	Body->SetNumberField(TEXT("kwp"), Kwp);
	if (!WeatherJson.IsEmpty())
	{
		TSharedPtr<FJsonObject> Wx;
		const TSharedRef<TJsonReader<>> R = TJsonReaderFactory<>::Create(WeatherJson);
		if (FJsonSerializer::Deserialize(R, Wx) && Wx.IsValid())
		{
			Body->SetObjectField(TEXT("weather"), Wx);
		}
	}
	FString Payload;
	const TSharedRef<TJsonWriter<>> W = TJsonWriterFactory<>::Create(&Payload);
	FJsonSerializer::Serialize(Body, W);

	const TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Req = FHttpModule::Get().CreateRequest();
	Req->SetURL(ServiceUrl + TEXT("/v1/forecast/snn"));
	Req->SetVerb(TEXT("POST"));
	Req->SetHeader(TEXT("Content-Type"), TEXT("application/json"));
	if (!ApiToken.IsEmpty())
	{
		Req->SetHeader(TEXT("Authorization"), TEXT("Bearer ") + ApiToken);
	}
	Req->SetTimeout(TimeoutSeconds);
	Req->SetContentAsString(Payload);
	Req->OnProcessRequestComplete().BindUObject(this, &UArienSnnForecastComponent::HandleResponse);
	Req->ProcessRequest();
}

void UArienSnnForecastComponent::HandleResponse(FHttpRequestPtr /*Request*/, FHttpResponsePtr Response, bool bOk)
{
	// The HTTP module calls back on the game thread by default, so delegates are safe to broadcast here.
	if (!bOk || !Response.IsValid())
	{
		OnForecastFailed.Broadcast(TEXT("Forecast service unreachable"));
		return;
	}
	if (Response->GetResponseCode() != 200)
	{
		OnForecastFailed.Broadcast(FString::Printf(TEXT("Forecast service error %d: %s"), Response->GetResponseCode(), *Response->GetContentAsString().Left(300)));
		return;
	}
	TSharedPtr<FJsonObject> Root;
	const TSharedRef<TJsonReader<>> R = TJsonReaderFactory<>::Create(Response->GetContentAsString());
	if (!FJsonSerializer::Deserialize(R, Root) || !Root.IsValid() || !Root->HasTypedField<EJson::Object>(TEXT("hourly")))
	{
		OnForecastFailed.Broadcast(TEXT("Unexpected forecast response"));
		return;
	}
	const TSharedPtr<FJsonObject> Hourly = Root->GetObjectField(TEXT("hourly"));
	const TArray<TSharedPtr<FJsonValue>>& Times = Hourly->GetArrayField(TEXT("time"));
	const TArray<TSharedPtr<FJsonValue>>& Kw = Hourly->GetArrayField(TEXT("kw"));
	const TArray<TSharedPtr<FJsonValue>>& PerKwp = Hourly->GetArrayField(TEXT("kw_per_kwp"));
	if (Times.Num() != Kw.Num() || Times.Num() != PerKwp.Num())
	{
		OnForecastFailed.Broadcast(TEXT("Forecast arrays differ in length"));
		return;
	}
	TArray<FArienHourlyForecast> Out;
	Out.Reserve(Times.Num());
	for (int32 i = 0; i < Times.Num(); ++i)
	{
		FArienHourlyForecast H;
		FDateTime::ParseIso8601(*Times[i]->AsString(), H.TimeUtc);   // "2026-12-04T13:00Z"
		H.KwUnshaded = static_cast<float>(Kw[i]->AsNumber());
		H.KwPerKwp = static_cast<float>(PerKwp[i]->AsNumber());
		Out.Add(H);
	}
	OnForecastReady.Broadcast(Out);
}

TArray<float> UArienSnnForecastComponent::ApplyShading(const TArray<FArienHourlyForecast>& Hours, const TArray<float>& UnshadedFraction)
{
	TArray<float> Out;
	Out.SetNumZeroed(Hours.Num());
	for (int32 i = 0; i < Hours.Num(); ++i)
	{
		const float F = UnshadedFraction.IsValidIndex(i) ? FMath::Clamp(UnshadedFraction[i], 0.f, 1.f) : 1.f;
		Out[i] = Hours[i].KwUnshaded * F;
	}
	return Out;
}

float UArienSnnForecastComponent::TotalKwh(const TArray<FArienHourlyForecast>& Hours)
{
	float Sum = 0.f;
	for (const FArienHourlyForecast& H : Hours) { Sum += H.KwUnshaded; }
	return Sum;
}
