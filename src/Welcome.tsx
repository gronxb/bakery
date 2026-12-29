import React from 'react'
import { View as V, Text as T, Image, ScrollView, useWindowDimensions } from '@bake-native/react'
import storefront from '../assets/welcome.jpg'
import { Account } from './Account'

const loaf =
  'M32 132 C32 90 85 43 147 36 L116 81 C111 90 122 96 129 88 L166 35 L193 36 L164 80 C158 90 171 96 177 87 L210 40 C253 51 281 89 281 132 Q281 151 261 151 H52 Q32 151 32 132Z'

export function Welcome(props: React.ComponentProps<typeof Account>) {
  const { width, height } = useWindowDimensions()
  const wide = width >= 850 && height >= 450
  return (
    <V className="app">
      <ScrollView className="grow">
        <V className="welcome" style={{ minHeight: height }}>
          <V className="signIn">
            <V className="line wordmark">
              <V className="appMark">
                <svg width="32" height="32" viewBox="0 -63 312 312">
                  <path d={loaf} fill="#fff" />
                </svg>
              </V>
              <T className="brand">Bakery</T>
            </V>
            <T className="welcomeTitle">Open your workspace</T>
            <T className="welcomeText">Sign in with the GitHub account you use for your projects.</T>
            <Account {...props} />
          </V>
        </V>
      </ScrollView>
      {wide && (
        <V className="artPanel">
          <Image
            style={{
              width: Math.min(width * 0.29, height * 0.49, 396),
              height: Math.min(height * 0.48, 400),
            }}
            source={storefront}
            resizeMode="cover"
            alt=""
          />
          <V className="mission">
            <T className="missionTitle">Run issues in parallel.</T>
            <T className="missionTitle">Merge in order.</T>
            <T className="missionText">
              Bakery finds GitHub issues your agents can tackle together and shows which pull requests need
              review.
            </T>
          </V>
        </V>
      )}
    </V>
  )
}
